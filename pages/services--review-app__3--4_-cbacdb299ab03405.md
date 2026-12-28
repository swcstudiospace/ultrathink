<!-- openwiki:v1 {"module":"services/review-app (3/4)","sourcesHash":"c606b0d163fd4c9eac6d9160120d41948e61560337866ad53af7961bc4e73fa5","sourceSha":"6d215e00c69416ebe952966c7de2e33793dca67b","sources":["services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-nodes.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts","services/review-app/sandbox.ts","services/review-app/scheduler.ts","services/review-app/server.ts","services/review-app/store.ts","services/review-app/types.ts","services/review-app/webhook.ts"]} -->
# services/review-app (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the GitHub App control plane that queues pull requests, runs the canonical review, publishes its score, and persists all state.

## Interface

- `services/review-app/publish.ts`: `createPublisher` returns `Publisher` (`startCheck`, `failCheck`, `publishScored`); pure planners `toCheckRunOutput`, `toReviewComments`, `parseDiffHunks`, `planThreadReconciliation`, `extractFindingKey`, `demotionNotice`, `artifactHashOf`. `services/review-app/server.ts` constructs the publisher for the dispatch service.
- `services/review-app/review-pipeline.ts`: `runReviewPipeline(input, deps)` returns `ReviewPipelineOutcome` (`scored` or `failed`). Called by `services/review-app/review-worker.ts` over its Unix-socket worker server.
- `services/review-app/repo-config.ts`: `parseRepoConfig`, `effectiveMode`, `assertRepoBudgetsTighten`, `loadRepoConfigFromBase`, `REPO_CONFIG_PATH`, `SERVER_BUDGET_DEFAULTS`, `DEFAULT_REPO_CONFIG`, `RepoConfigError`.
- `services/review-app/store.ts`: `openReviewStore` returns the `ReviewStore` interface (installations, deliveries, jobs, emissions, review nodes, manifest states). `services/review-app/types.ts` supplies `REVIEW_MODES`, `ReviewMode`, `JobState`, `ACTIVE_JOB_STATES`, `ReviewJob`, `InstallationRecord`, `FIX_WITH_CLAUDE_ACTION_ID`.
- `services/review-app/webhook.ts`: `handleWebhook` and `verifyWebhookSignature`; routed from `createReviewApp` in `services/review-app/server.ts` at `POST /github/webhook`.
- `services/review-app/sandbox.ts`: `buildSandboxArgs`, `createSandboxRunner`; `services/review-app/scheduler.ts`: `retryHoldMs`, `scheduleTick`; `services/review-app/review-nodes.ts`: `detectNodeLog`, `createReviewNodeService`. `services/review-app/reconcile.ts` and `services/review-app/review-worker.ts` export nothing and run only under `import.meta.main`.

## Contracts

- Publishing is idempotent by construction: check runs are adopted by `external_id = job:<​jobId>` plus check name and optional app id, reviews by head commit plus ``, inline threads by ``. Annotations are sent in batches of 50; text is truncated to 65,535 characters.
- `toCheckRunOutput` maps advisory mode to `neutral` or `action_required` when blocking questions exist; non-advisory emits `success` only when `result.isFive`, otherwise `action_required` or `failure`. The Fix with Muse action appears only when non-advisory, mode is `fix` or `merge`, `fork === false`, and the score is below 5.
- `toReviewComments` posts a finding inline only when its full line range lies inside one diff hunk for that file; otherwise it is returned in `summaryOnlyKeys`. `planThreadReconciliation` skips resolved and foreign threads, resolves refuted or vanished findings, reposts outdated ones, and leaves still-present ones.
- `publishScored` invokes `requireLive` before review creation, before the 422 retry with empty comments, and before each thread action. A 422 from review creation is retried once with no inline comments; other errors propagate.
- `parseRepoConfig` rejects non-JSON, non-objects, unknown keys, wrong types, and any numeric bound above its ceiling with `RepoConfigError`; `null` yields the default. `loadRepoConfigFromBase` trims and requires a non-empty base ref and reads only `REPO_CONFIG_PATH` at that ref. `effectiveMode` returns `off` when disabled and otherwise the lower of server mode and `modeCeiling` by `REVIEW_MODES` order.
- `runReviewPipeline` returns a typed `failed` outcome with no score for empty diffs, oversize diffs, Ember transport or output errors, and grounding failures; a `scored` outcome is produced only after Ember, grounding, gauntlet, and scoring complete.
- The store opens SQLite in WAL mode, runs `quick_check` before migrations, and enforces one active job per PR via a partial unique index. Job claims are stage-specific (`queued`, `reviewing`, `gate_ready`), reset `attempts` on stage change, and reclaim only expired leases of the same owner. Review-node snapshots are append-only: shorter or divergent transition histories are `rejected`, identical ones `unchanged`.
- `handleWebhook` returns 404 when mode is `off` or no secret is set, 415 for non-JSON, 400 for missing delivery/event headers or malformed payloads, 413 over `maxBodyBytes`, 401 for a bad `sha256=` HMAC (compared with `timingSafeEqual`), 200 for duplicates, 503 on store errors, and 202 otherwise.
- `scheduleTick` arms the next tick only after the previous settles and swallows errors thrown by `onError`. `retryHoldMs` is exponential from 60s capped at 15 minutes, raised to any GitHub retry hint capped at one hour.

## Connections

`services/review-app/publish.ts` depends on `src/review/confidence-score.ts`, `src/review/artifact-store.ts`, `./app-auth.ts`, `./github-client.ts`, `./review-pipeline.ts`, and `./types.ts`. `services/review-app/review-pipeline.ts` wires `src/review/muse-ember.ts`, `finding-card.ts`, `prover.ts`, `adversary.ts`, `routing.ts`, `calibration.ts`, and `src/redact.ts`. `services/review-app/review-worker.ts` builds completers via `src/muse/complete.ts`, `src/muse/coder.ts`, `src/muse/types.ts`, and `src/review/openrouter.ts`, and runs witnesses through `./sandbox.ts`. `services/review-app/server.ts` composes config, store, ingestion, dispatch, merge, work-order, escalation, KB-pack, and review-node services; `services/review-app/reconcile.ts` composes ingestion alone. `services/review-app/review-nodes.ts` parses node logs via `src/ship/review-node.ts`.

## Review notes

Check marker and `external_id` formats first: changing them breaks adoption of existing checks, reviews, and threads. Recheck the fix-action gate and the webhook's `gate_ready`, sub-5, same-repo, and own-app checks together, since both sides must agree. Verify any new repo-config key is added to the allowlist, validated, and cannot raise a server ceiling. Confirm pipeline changes preserve the no-score-on-failure contract and that sandbox argv keeps `--clearenv`, `--unshare-net`, and the read-only `/work` bind unless `writableWork` is set. For store changes, test lease reclaim per stage, supersede on new head, and divergent review-node rejection.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/publish.ts`
- `services/review-app/reconcile.ts`
- `services/review-app/repo-config.ts`
- `services/review-app/review-nodes.ts`
- `services/review-app/review-pipeline.ts`
- `services/review-app/review-worker.ts`
- `services/review-app/sandbox.ts`
- `services/review-app/scheduler.ts`
- `services/review-app/server.ts`
- `services/review-app/store.ts`
- `services/review-app/types.ts`
- `services/review-app/webhook.ts`
