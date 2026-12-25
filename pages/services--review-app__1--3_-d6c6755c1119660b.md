<!-- openwiki:v1 {"module":"services/review-app (1/3)","sourcesHash":"37ced72ec4cf6ef0fad2a6fbb3984f17268f8faaa6ff76a8abe381ee812241e7","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/review-app/actions-fix.ts","services/review-app/app-auth.ts","services/review-app/checkout.ts","services/review-app/config.ts","services/review-app/dispatch.ts","services/review-app/fix-pipeline.ts","services/review-app/github-client.ts","services/review-app/http.ts"]} -->
# services/review-app (1/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the GitHub review control plane and a standalone Actions fix round that review pull requests, optionally produce a patch, and publish or hand off the result.

## Interface (exported names and what calls them)

- `services/review-app/actions-fix.ts` exports `BOT_COMMIT_NAME`, `BOT_COMMIT_EMAIL`, `botRoundShas`, `completerEnvFor`, `runActionsFix`, `parseActionsFixArgs`, and `ActionsFixInput`/`ActionsFixResult`/`ActionsFixDeps`; its `import.meta.main` guard parses argv with `parseActionsFixArgs` and calls `runActionsFix`.
- `services/review-app/app-auth.ts` exports `TOKEN_ROLES`, `InstallationToken`, `AppAuthError`, `createAppJwt`, `TokenBroker`/`TokenBrokerDeps`, `createTokenBroker`, and `loadTokenBroker`; `loadTokenBroker` builds the broker consumed via `TokenBroker.mint` by `services/review-app/dispatch.ts`.
- `services/review-app/checkout.ts` exports `GitRunner`, `createGitRunner`, `gitAuthEnv`, `PreparedCheckout`/`CheckoutDeps`, and `prepareCheckout`, used by the dispatch service.
- `services/review-app/config.ts` exports credential-file constants, `ReviewConfigError`, `ReviewAppConfig`, and `loadReviewConfig`, which supplies config types to `services/review-app/app-auth.ts` and `services/review-app/dispatch.ts`.
- `services/review-app/dispatch.ts` exports `DispatchDeps`, `DispatchSummary`, and `createDispatchService`, whose returned `runOnce(limit, signal)` claims and processes jobs.
- `services/review-app/fix-pipeline.ts` exports `FixPipelineInput`/`FixPipelineBudgets`, `fixBudgetCheck`, `FixPipelineOutcome`/`FixPipelineDeps`, and `runFixPipeline`, called by `services/review-app/actions-fix.ts` and reached over the worker protocol from `services/review-app/dispatch.ts`.
- `services/review-app/github-client.ts` exports `GitHubApiError`, PR/check/review record types, `GitHubClient`, and `createGitHubClient`.
- `services/review-app/http.ts` exports `jsonResponse` and `htmlResponse`; no caller is shown in the given sources.

## Contracts (invariants and failure behaviour the code enforces)

- `runActionsFix` in `services/review-app/actions-fix.ts` always writes result JSON and summary Markdown through `finish`/`handoff` and returns `patched` or a typed `handoff`; refusals include head mismatch, dirty workspace, missing git objects or merge base, invalid config, mode below `fix`, unknown model, empty diff, round/invocation budget exhaustion, review/fix failure, already-5/5, unproven blocker/major, no supported findings, rejected patch, and final re-evaluation failure. Writes occur only after `evaluatePatch` succeeds and every `fix.files` path is in the evaluated set and passes `workspaceTarget`, which rejects absolute/Windows paths, `..`, empty paths, symlinked components, non-directory ancestors, and escapes; a zero-file patched outcome is a handoff.
- `botRoundShas` counts only exact bot name/email plus the round subject prefix, parsing the PR number numerically; budgets are `Math.min` of env ceilings and base-branch repo config, and the invocation guard increments before calling a completer and throws `InvocationBudgetError` at the cap without calling the transport.
- `services/review-app/app-auth.ts` mints only roles present in `TOKEN_ROLES`, caches per installation/repository/role, reuses a token only when more than five minutes remain, caps token responses, and throws `AppAuthError` without embedding token values; `loadTokenBroker` returns `undefined` when registration material is absent.
- `services/review-app/checkout.ts` passes the token only via `GIT_CONFIG_*` environment, kills the git process group on timeout/abort, deletes a partial mirror and the job directory on failure, and throws unless detached checkout HEAD equals the requested SHA.
- `services/review-app/config.ts` throws `ReviewConfigError` for invalid mode, port, origin, substrate URL, app id, owner kind, budget, stored-identity JSON, missing env-named credential files, or an empty webhook-secret file; missing App credentials instead yield `registered: false`, and both BYO lanes set degrades to `lane: "unregistered"`.
- `services/review-app/dispatch.ts` renews leases by heartbeat, aborts git work on lease loss or shutdown, requeues retryable failures with backoff up to five attempts, ends pipeline failures as `action_required`/`needs_human`, and gates fixes on mode, non-fork, label or per-job `fix.requested`, proven findings, and round/per-PR/daily invocation budgets; commits go through `createCommitOnBranch` with an expected head OID.
- `services/review-app/fix-pipeline.ts` rejects before calling the coder when `fixBudgetCheck` is breached, rejects empty/non-applying patches, failed witnesses, and failed tests, and re-evaluates the final sandbox diff before returning files.
- `services/review-app/github-client.ts` refuses redirects, caps bodies and pagination, follows `next` links only under the API base, and throws `GitHubApiError` carrying status/retry hint without response bodies.

## Connections (what it depends on)

`services/review-app/actions-fix.ts` depends on `src/muse/complete.ts`, `src/muse/coder.ts`, `src/muse/types.ts`, `src/redact.ts`, `src/review/openrouter.ts`, `src/review/prover.ts`, `src/ship/git-safe-diff.ts`, and sibling `fix-pipeline.ts`, `patch-policy.ts`, `repo-config.ts`, `review-pipeline.ts`, `sandbox.ts`. `services/review-app/dispatch.ts` depends on sibling `app-auth.ts`, `checkout.ts`, `config.ts`, `github-client.ts`, `publish.ts`, `patch-policy.ts`, `fix-pipeline.ts`, `scheduler.ts`, `store.ts`, `review-pipeline.ts`, `repo-config.ts`, `types.ts`, `worker-protocol.ts`, plus `src/review/artifact-store.ts`, `src/review/calibration.ts`, and `src/review/confidence-score.ts`. `services/review-app/app-auth.ts` and `services/review-app/github-client.ts` call GitHub REST/GraphQL via `fetch`; `services/review-app/checkout.ts` and `services/review-app/fix-pipeline.ts` spawn `git`.

## Review notes (what to check when it changes)

- Check any change to budget parsing, `Math.min` tightening, bot-round matching, or invocation counting against both lanes, since Actions counts in-process while dispatch counts persisted `model.invocation` events.
- Check token-role edits in `services/review-app/app-auth.ts` role-by-role, and confirm new secrets never enter argv, URLs, errors, artifacts, or summaries.
- Check path handling in `workspaceTarget`, checkout cleanup, and patch re-evaluation together; widening one write path without the others breaks the write gate.
- Check lease, heartbeat, shutdown, and CAS-head handling in `services/review-app/dispatch.ts` for publish/push after supersession, and verify handoffs still write no workspace files in `services/review-app/actions-fix.ts`.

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
