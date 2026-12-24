<!-- openwiki:v1 {"module":"src (1/4)","sourcesHash":"621ea64292c7b7f3d8c65334b7e41559b666e49e6e097921b47c522cbe2d1504","sourceSha":"6888b1150fa09cbd49c6a7d31abef62b8c36d231","sources":["src/completion-report.ts","src/config.ts","src/cursor/pstack.ts","src/env-registry.ts","src/failover/chain.ts","src/failover/classify.ts","src/github-app/installation-token.ts","src/github-app/oauth-store.ts","src/github-app/server.ts","src/github-app/webhook.ts","src/greptile/tenant.ts","src/hindsight/cli.ts"]} -->
# src (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src` provides shared completion reporting, layered configuration, environment validation, completer failover, Cursor pstack bridging, GitHub App authentication and webhooks, and integration helpers.

## Interface

- `src/completion-report.ts` exports `CompletionReport`, `runWithAttemptReporting`, `reportedAttemptsOf`, `reportedSuccessAttempts`, `reportSuccessAttempts`, `attachReport`, `readReport`, `evidenceSection`, `evidenceBlocksShip`, `trainSection`, `trainBlocksShip`, `withTrain`, `ciReceipts`, and `withEvidence`; `src/failover/chain.ts` calls `attachReport` and `readReport`.
- `src/config.ts` exports `defaultConfig`, `mergeConfig`, `userConfigPath`, `claudeConfigPaths`, `loadConfig`, and the `UltrathinkConfig` family; `src/hindsight/cli.ts` calls `loadConfig` and `claudeConfigPaths`.
- `src/cursor/pstack.ts` exports `resolvePstack`, `skillPath`, `resolveWorkbookFile`, `gsdCommandNames`, `detectStage`, `buildBlock`, `DEFAULT_MAPPING`, and related types.
- `src/env-registry.ts` exports `ENV_REGISTRY` and `validateEnv`, returning `EnvFinding` values.
- `src/failover/classify.ts` exports `classifyFailure`, `isFailoverWorthy`, `isPersistedFailure`, and `failureCooldownMs`; `src/failover/chain.ts` exports `createCooldownLedger` and `createFailoverCompleter`.
- `src/github-app/installation-token.ts` exports `resolveAppConfig`, `createAppJwt`, `requestInstallationToken`, `requestRepoInstallationToken`, and `InstallationTokenCache`. `src/github-app/oauth-store.ts` exports `createMuseOAuthStore`, `resolveMuseOAuthToken`, and `adoptAuthorMuseToken`. `src/github-app/webhook.ts` exports `verifyWebhookSignature`, `routeWebhookEvent`, `handleWebhookRequest`, `extractReviewTarget`, `buildWorkflowDispatch`, and `FIX_COMMENT_COMMAND`; `src/github-app/server.ts` exports `factsFromPayload`, `createWebhookHandler`, and `createGithubDispatch` and wires them together.
- `src/greptile/tenant.ts` exports `tenantReason`. `src/hindsight/cli.ts` exports `runHindsightCommand`.

## Contracts

- `attachReport` in `src/completion-report.ts` defines a non-enumerable property keyed by `Symbol.for(...)` and silently does nothing for non-objects or frozen objects; `readReport` follows at most four `cause` links, validates `attempts` as finite, and returns `undefined` on hostile getters.
- `reportSuccessAttempts` sums only integer counts of at least 1, only inside the `AsyncLocalStorage` store and before settlement; `reportedAttemptsOf` reads only an integer settlement snapshot of at least 1.
- `evidenceSection` floors positive finite event counts, otherwise uses 0, clamps age at 0, and sets `blocked` only for a failed verdict without a valid non-blank override; `trainSection` returns `dry-run`/`not-cited`/unblocked without a citation and otherwise blocks on invalid closeout hash, failed inclusion, or failed joint verdict without a valid override. `ciReceipts` skips non-positive or non-integer PR numbers, converts reader failures to `checks: "none"`, and stamps one `readAt` for the batch.
- `mergeConfig` in `src/config.ts` returns `base` unchanged for a missing file; for project layers it leaves `think`, `notion`, `linear`, `pstack`, `swarm`, `ui`, and `recallSettings` from `base` and uses tightening merges for `hitl`, `track`, and `ship`. `loadConfig` applies files in order.
- `resolvePstack` in `src/cursor/pstack.ts` returns `{ reason }` instead of throwing, requires `.cursor-plugin/plugin.json` with `name === "pstack"` and a zero-byte `.cache-complete`, and sorts by semver, prerelease status, then marker mtime. `detectStage` returns `stage: null` with a reason for non-strings and unmapped input. `buildBlock` returns `{ reason }` when no skill resolves or one entry exceeds `cap`.
- `validateEnv` in `src/env-registry.ts` produces findings in registry order, treats blank as unset, checks kind, range, alias conflicts, disable values, and padded raw-reader values, and builds messages from names and expectations.
- `createFailoverCompleter` in `src/failover/chain.ts` throws when given no candidates, returns a single candidate untouched, rethrows non-failover-worthy failures immediately, cools failover-worthy failures, probes only the earliest-expiring candidate when all are failing, and throws a `FailoverError` carrying the last report or `{ attempts: Math.max(1, failed.length) }`.
- `verifyWebhookSignature` in `src/github-app/webhook.ts` returns false for missing secret, missing or malformed `sha256=` signature, or length mismatch, and otherwise uses `timingSafeEqual`. `resolveAppConfig` in `src/github-app/installation-token.ts` returns `undefined` when app id, installation id, or a private key containing `PRIVATE KEY` is missing. `createMuseOAuthStore` in `src/github-app/oauth-store.ts` rejects logins failing its regex or containing `..`, creates the directory with mode `0o700`, and writes token files with mode `0o600`. `runHindsightCommand` in `src/hindsight/cli.ts` returns code 2 for usage errors, 1 for failure or not-ready, and 0 for success.

## Connections

- `src/completion-report.ts` depends on types from `src/gateway/evidence.ts` and on `assessTrainProof`, `Closeout`, and `TrainCitation` from `src/workflow/train-proof.ts`, plus `AsyncLocalStorage` from `node:async_hooks`.
- `src/config.ts` depends on default configs and types from `src/claude/complete.ts`, `src/cursor/pstack.ts`, `src/gateway/types.ts`, `src/hindsight/types.ts`, `src/ragflow/types.ts`, `src/decisions/types.ts`, `src/grok/types.ts`, `src/hitl/types.ts`, `src/ship/types.ts`, `src/muse/types.ts`, `src/recall/config.ts`, `src/teach/types.ts`, `src/think/types.ts`, `src/host/types.ts`, and `src/route-defaults.ts`, and on merge helpers under `src/config/`.
- `src/env-registry.ts` depends on `resolveDecisionsUrl` from `src/decisions/client.ts`, `HOSTS` from `src/host/types.ts`, and `checkServiceUrl` from `src/net/safe-url.ts`.
- `src/failover/chain.ts` depends on `src/claude/atomic.ts`, `src/claude/complete.ts`, `src/redact.ts`, `src/shared.ts`, `src/teach/redact.ts`, `src/completion-report.ts`, and `src/failover/classify.ts`; `src/failover/classify.ts` depends only on `isAbortError` from `src/shared.ts` beyond its own tables.
- `src/github-app/server.ts` depends on `src/github-app/installation-token.ts` and `src/github-app/webhook.ts`; `src/github-app/webhook.ts` depends on `MUSE_FIX_ACTION_ID` from `src/ship/muse-check.ts`; `src/github-app/installation-token.ts` and `src/failover/chain.ts` use `redactSecrets` from `src/redact.ts`.
- `src/hindsight/cli.ts` depends on `src/config.ts`, `src/gateway/types.ts`, `src/teach/types.ts`, `src/mcp/store.ts`, `src/hindsight/client.ts`, `src/hindsight/settings.ts`, and `src/hindsight/types.ts`. `src/greptile/tenant.ts` depends on helpers from `src/shared.ts`. `src/cursor/pstack.ts` uses synchronous `node:fs` and `node:path` APIs behind an injectable `PstackFs`.

## Review notes

- Check project-layer handling in `mergeConfig`, attempt accounting and settlement behaviour in `src/completion-report.ts`, and cooldown persistence merging in `createCooldownLedger` when any of those change.
- Check redaction and length caps in `src/failover/chain.ts`, `src/github-app/installation-token.ts`, and `src/hindsight/cli.ts`, and that `validateEnv` messages still contain no values.
- Check quote, fence, and line-start handling in `withoutQuotedCommands` and `commandInvocations` in `src/cursor/pstack.ts` against quoted or multi-line prompts.
- Check webhook routing in `routeWebhookEvent` for event/action combinations, author-association gating, and the exact or prefix match on `FIX_COMMENT_COMMAND`.
- Check that `evidenceSection`, `trainSection`, and `ciReceipts` still pass states through without substituting fabricated passing or verified values.

<!-- openwiki:generated -->

## Used by

- `hooks/answers.ts`
- `hooks/compact-reset.ts`
- `hooks/engine.ts`
- `hooks/flow-eval.ts`
- `hooks/pr-sync.ts`
- `hooks/stop.ts`
- `hooks/uplift.ts`
- `scripts/cursor-hooks.ts`
- `scripts/cursor-plugin.ts`
- `scripts/hosted-swarm-experiment.ts`
- `scripts/mcp-register.ts`
- `scripts/onboard.ts`
- `scripts/reconcile-filing.ts`
- `scripts/render-env-docs.ts`
- `scripts/setup.ts`
- `services/review-app/actions-fix.ts`
- `services/review-app/checkout.ts`
- `services/review-app/dispatch.ts`
- `services/review-app/fix-pipeline.ts`
- `services/review-app/jobs.ts`

## Files

- `src/completion-report.ts`
- `src/config.ts`
- `src/cursor/pstack.ts`
- `src/env-registry.ts`
- `src/failover/chain.ts`
- `src/failover/classify.ts`
- `src/github-app/installation-token.ts`
- `src/github-app/oauth-store.ts`
- `src/github-app/server.ts`
- `src/github-app/webhook.ts`
- `src/greptile/tenant.ts`
- `src/hindsight/cli.ts`
