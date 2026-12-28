<!-- openwiki:v1 {"module":"services/review-app (1/4)","sourcesHash":"354f57e3c6175c4b2c01f3352e066c4c6c551cbc553be109b106a2ced8e16fd9","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/review-app/actions-fix.ts","services/review-app/app-auth.ts","services/review-app/checkout.ts","services/review-app/config.ts","services/review-app/dispatch.ts","services/review-app/escalation.ts","services/review-app/fix-pipeline.ts"]} -->
# services/review-app (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase reviews same-repository pull requests, optionally produces one bounded fix patch, and escalates pull requests whose reviews do not converge.

## Interface

- `services/review-app/actions-fix.ts` exports `BOT_COMMIT_NAME`, `BOT_COMMIT_EMAIL`, `ActionsFixInput`, `ActionsFixResult`, `ActionsFixDeps`, `botRoundShas`, `completerEnvFor`, `runActionsFix`, and `parseActionsFixArgs`. Its `import.meta.main` block calls `parseActionsFixArgs` and then `runActionsFix`. Inside `runActionsFix`, injected or default implementations of the review pipeline, fix pipeline, sandbox runner, git runner, and file writers are called.
- `services/review-app/app-auth.ts` exports `TOKEN_ROLES`, `InstallationToken`, `AppAuthError`, `createAppJwt`, `TokenBroker`, `AppBroker`, `TokenBrokerDeps`, `createTokenBroker`, and `loadTokenBroker`. `loadTokenBroker` calls `createTokenBroker` only when the configured App identity and private-key path are present.
- `services/review-app/checkout.ts` exports `GitRunner`, `createGitRunner`, `gitAuthEnv`, `PreparedCheckout`, `CheckoutDeps`, and `prepareCheckout`. `services/review-app/dispatch.ts` uses `prepareCheckout` as its default checkout function.
- `services/review-app/config.ts` exports credential-file constants, `ReviewConfigError`, `ReviewAppConfig`, and `loadReviewConfig`.
- `services/review-app/dispatch.ts` exports `DispatchDeps`, `DispatchSummary`, and `createDispatchService`; the returned object exposes `runOnce`.
- `services/review-app/escalation.ts` exports `ESCALATION_MARKER`, `SILENT_AFTER_MS`, `EscalationSummary`, `EscalationServiceDeps`, and `createEscalationService`; the returned object exposes `runOnce`.
- `services/review-app/fix-pipeline.ts` exports `FixPipelineInput`, `FixPipelineBudgets`, `fixBudgetCheck`, `FixPipelineOutcome`, `FixPipelineDeps`, and `runFixPipeline`. `services/review-app/actions-fix.ts` calls `runFixPipeline` directly; `services/review-app/dispatch.ts` instead sends fix work through its injected or default worker dispatch function.

## Contracts

- `services/review-app/actions-fix.ts` returns a `patched` or `handoff` result and its `finish` function writes both the result JSON and summary Markdown on each outcome shown. It returns `handoff` for moved head, dirty workspace, unavailable git objects, invalid configuration, mode below `fix`, unknown model, exhausted round or invocation budgets, failed review, an existing 5/5 result, unproven blocker or major findings, no supported findings, rejected patches, and final-patch re-evaluation failure. A guarded completer increments the invocation count before calling the wrapped completer and throws `InvocationBudgetError` without calling it once the cap is reached. `workspaceTarget` rejects empty, absolute, drive-prefixed, and `..` paths and rejects symlink or non-directory ancestors found by `lstatSync`. `botRoundShas` counts a round only when author name, author email, subject prefix, and parsed pull-request number all match.
- `services/review-app/app-auth.ts` caches minted tokens in a process-local `Map`, reuses a cached token only when more than five minutes remain before expiry, and throws `AppAuthError` for transport failure, non-success status, oversized response, non-JSON response, or missing token/expiry fields.
- `services/review-app/config.ts` throws `ReviewConfigError` for invalid mode, port, public origin, substrate URL, App id, owner kind, budget values, missing env-named credential files, malformed stored identity JSON, or an empty webhook-secret file. Missing App credentials produce `registered: false`. Setting both BYO credential variables, or naming an unusable auth directory, produces the `unregistered` BYO lane.
- `services/review-app/checkout.ts` terminates a git child’s process group after timeout or abort, escalates to `SIGKILL` after a grace period, throws `CheckoutError` for a non-zero git exit, removes the job directory after failure, and returns a checkout only after `rev-parse HEAD` equals the requested head SHA.
- `services/review-app/dispatch.ts` claims jobs only in `check`, `fix`, or `merge` mode, heartbeats the lease while processing, and requeues retryable failures only while `attempts <​ 5`. Its fix path returns without engaging when the result is 5/5, the pull request is from a fork, or neither the `ultrathink:fix` label nor a `fix.requested` event for that job is present. Repo budget values tighten server ceilings through `Math.min`; they do not raise them in `resolveLoopBudgets`.
- `services/review-app/escalation.ts` skips draft, fork, and non-open pull requests, persists a first-run baseline, and skips pull requests whose head-commit time and opening time are both at or before that baseline. Silence dedupe keys include repository, pull request, head, and kind; non-convergence uses a stored per-pull-request key.
- `services/review-app/fix-pipeline.ts` checks `fixBudgetCheck` before calling the coder, rejects an empty patch, evaluates the coder patch before applying it, rejects witness or test failure after applying it, re-evaluates the final diff, reads returned file contents from the writable copy, and removes its temporary work root in a `finally` block.

## Connections

- `services/review-app/actions-fix.ts` depends on completer, coder, model-resolution, redaction, OpenRouter selection, prover-runner, safe-diff, fix-pipeline, patch-policy, repo-config, review-pipeline, and sandbox modules under `src/` and `services/review-app/`.
- `services/review-app/app-auth.ts` depends on `node:crypto`, `node:fs`, and `ReviewAppConfig` from `services/review-app/config.ts`; its `mint` and `listInstallations` functions call the configured GitHub API base URL through `fetch`.
- `services/review-app/checkout.ts` depends on `node:child_process`, filesystem and path modules, and redaction from `src/redact.ts`.
- `services/review-app/dispatch.ts` depends on the store, publisher, GitHub client, token broker, checkout, patch policy, repo config, worker protocol, scheduler, artifact store, calibration ledger, confidence-score check name, and redaction modules.
- `services/review-app/escalation.ts` depends on the store, GitHub client, App broker, work-order service, Muse check name, and work-order requirements.
- `services/review-app/fix-pipeline.ts` depends on the Muse coder, prover, safe-diff flags, patch policy, and sandbox runner.

## Review notes

- Check any change to path handling in `services/review-app/actions-fix.ts` against absolute paths, `..` segments, symlinked ancestors, and targets outside the evaluated patch file set.
- Check budget changes for double-counting or missed counting across primary, adversary, coder, fallback, review, and fix completer leaves.
- Check changes to `TOKEN_ROLES` in `services/review-app/app-auth.ts` permission by permission, because `mint` sends the role’s table entry directly in the token request.
- Check dispatch changes for lease loss, shutdown, retry-attempt handling, and whether state is written after `completeReviewJob` or a CAS commit call.
- Check escalation changes for baseline handling, head movement, cached verdict reuse, and dedupe-key changes.
- Check fix-pipeline changes for operations that run before the first `evaluatePatch`, and for files entering the returned set without appearing in the final evaluated patch.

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
