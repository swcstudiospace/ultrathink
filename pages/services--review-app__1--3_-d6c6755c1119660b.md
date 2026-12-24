<!-- openwiki:v1 {"module":"services/review-app (1/3)","sourcesHash":"893308128dd163c144a9963a07e2dba610ac8f10404d6add1041a3c50facdb60","sourceSha":"c3e94e43ec126b96d2ea2c513404b1e86756d933","sources":["services/review-app/actions-fix.ts","services/review-app/app-auth.ts","services/review-app/checkout.ts","services/review-app/config.ts","services/review-app/dispatch.ts","services/review-app/fix-pipeline.ts","services/review-app/github-client.ts","services/review-app/http.ts","services/review-app/jobs.ts"]} -->
# services/review-app (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the GitHub App review control plane and a single-process Actions fix lane that review, optionally patch, and report on same-repository pull requests.

## Interface

`services/review-app/actions-fix.ts` exports `BOT_COMMIT_NAME`, `BOT_COMMIT_EMAIL`, `botRoundShas`, `completerEnvFor`, `runActionsFix`, `parseActionsFixArgs`, and the `ActionsFixInput`, `ActionsFixResult`, and `ActionsFixDeps` types; its `import.meta.main` block parses `--repo`, `--pr`, `--base-sha`, `--head-sha`, `--workspace`, `--result`, and `--summary`. `services/review-app/app-auth.ts` exports `TOKEN_ROLES`, `InstallationToken`, `AppAuthError`, `createAppJwt`, `TokenBroker`, `TokenBrokerDeps`, `createTokenBroker`, and `loadTokenBroker`. `services/review-app/checkout.ts` exports `gitAuthEnv`, `PreparedCheckout`, `CheckoutDeps`, `GitRunner`, and `prepareCheckout`. `services/review-app/config.ts` exports credential-file constants, `ReviewConfigError`, `ReviewAppConfig`, and `loadReviewConfig`. `services/review-app/dispatch.ts` exports `DispatchDeps`, `DispatchSummary`, and `createDispatchService` with `runOnce`. `services/review-app/fix-pipeline.ts` exports `FixPipelineInput`, `FixPipelineBudgets`, `fixBudgetCheck`, `FixPipelineOutcome`, `FixPipelineDeps`, and `runFixPipeline`. `services/review-app/github-client.ts` exports `GitHubApiError`, request and record types including `GitHubPullRequest` and `CheckRunRecord`, the `GitHubClient` interface, and `createGitHubClient`. `services/review-app/http.ts` exports `jsonResponse` and `htmlResponse`. `services/review-app/jobs.ts` exports `IngestionDeps`, `IngestionSummary`, `ReconcileSummary`, and `createIngestionService` with `runOnce` and `reconcileOnce`.

## Contracts

`runActionsFix` in `services/review-app/actions-fix.ts` always returns an `ActionsFixResult` with `status` `patched` or `handoff`; `finish` writes the JSON result and markdown summary on every outcome reached through it. It returns `handoff` with distinct `reason` values for moved head, dirty workspace, unavailable git objects, invalid config, mode below `fix`, unknown model, budget exhaustion, review failure, an existing 5/5, unproven blocker or major findings, no supported findings, rejected patches, and final-patch rejection. Patch files are written only after `evaluatePatch` succeeds and after each path passes `workspaceTarget` and belongs to the evaluated file set.

In `services/review-app/app-auth.ts`, `createTokenBroker.mint` looks up `TOKEN_ROLES[input.role]`, returns a cached token when more than five minutes remain before expiry, otherwise posts to `/app/installations/{id}/access_tokens`, rejects non-OK, oversized, non-JSON, and malformed responses with `AppAuthError`, and caches by installation, repository, and role. `loadTokenBroker` returns `undefined` when the config is unregistered or lacks app id or private-key path.

`prepareCheckout` in `services/review-app/checkout.ts` fetches or mirror-clones, clones with `--shared --no-checkout`, checks out the requested head detached, throws `CheckoutError` unless `rev-parse HEAD` equals that head, and removes the job directory on failure. `loadReviewConfig` in `services/review-app/config.ts` throws `ReviewConfigError` for invalid mode, port, origin, GitHub app id, owner kind, budget values, missing env-named credential files, malformed stored credentials, and an empty webhook secret file; missing GitHub App credentials set `registered` to false instead. `createGitHubClient` in `services/review-app/github-client.ts` uses `redirect: "error"`, bounds response bodies, follows pagination only while the next link starts with the API base, and throws `GitHubApiError` with status and optional retry timing. Ingestion and dispatch in `services/review-app/jobs.ts` and `services/review-app/dispatch.ts` bound attempts at five and transition failed jobs to named terminal states or requeue them.

## Connections

`services/review-app/actions-fix.ts` depends on `../../src/muse/complete.ts`, `../../src/muse/coder.ts`, `../../src/muse/types.ts`, `../../src/redact.ts`, `../../src/review/openrouter.ts`, `../../src/review/prover.ts`, and `../../src/ship/git-safe-diff.ts`, plus sibling `fix-pipeline.ts`, `patch-policy.ts`, `repo-config.ts`, `review-pipeline.ts`, and `sandbox.ts`. `services/review-app/dispatch.ts` depends on sibling auth, checkout, config, GitHub client, publishing, patch-policy, fix-pipeline, store, repo-config, types, and worker-protocol modules, and on `../../src/review/artifact-store.ts`, `../../src/review/calibration.ts`, `../../src/review/confidence-score.ts`, and `../../src/redact.ts`. `services/review-app/fix-pipeline.ts` depends on `../../src/muse/coder.ts`, `../../src/review/prover.ts`, `../../src/ship/git-safe-diff.ts`, sibling `patch-policy.ts` and `sandbox.ts`, and `../../src/redact.ts`. `services/review-app/app-auth.ts` uses `node:crypto` and reads the private key through `node:fs`. `services/review-app/checkout.ts`, `services/review-app/actions-fix.ts`, and `services/review-app/fix-pipeline.ts` spawn `git` through replaceable runner seams.

## Review notes

Check that changes to `services/review-app/actions-fix.ts` preserve the ordering of head, cleanliness, object, mode, model, and budget gates before any model call or workspace write, and that `workspaceTarget` still rejects absolute paths, `..` segments, symlinks, and non-directory ancestors. Check that changes to `services/review-app/app-auth.ts`, `services/review-app/checkout.ts`, and `services/review-app/github-client.ts` keep tokens out of returned errors and argv, keep response-size bounds, and keep 404 handling narrow. Check that changes to `services/review-app/dispatch.ts` and `services/review-app/fix-pipeline.ts` keep budget checks before coder calls and again before commits or writes, keep unproven blocker and major findings out of the coder input, and keep patch evaluation repeated after the pipeline returns. Check that config changes in `services/review-app/config.ts` and `services/review-app/repo-config.ts` usage do not let repository values loosen server ceilings.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/actions-fix.ts`
- `services/review-app/app-auth.ts`
- `services/review-app/checkout.ts`
- `services/review-app/config.ts`
- `services/review-app/dispatch.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/github-client.ts`
- `services/review-app/http.ts`
- `services/review-app/jobs.ts`
