<!-- openwiki:v1 {"module":"services/review-app (3/4)","sourcesHash":"9da9bf34839ff2e20edadb5c620255e0b4ef7053a2e082a75fc9eb1f1733e629","sourceSha":"78da6cd8e891621f651c80746b4d4dffc36b0343","sources":["services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-nodes.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts","services/review-app/sandbox.ts","services/review-app/scheduler.ts","services/review-app/server.ts","services/review-app/store.ts","services/review-app/types.ts","services/review-app/watchdog.ts","services/review-app/webhook.ts"]} -->
# services/review-app (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the review control plane's publishing, configuration, review execution, scheduling, storage, and webhook handling for pull-request jobs.

## Interface

- `services/review-app/publish.ts` exports `extractFindingKey`, `demotionNotice`, `toCheckRunOutput`, `parseDiffHunks`, `toReviewComments`, `planThreadReconciliation`, `createPublisher`, `artifactHashOf`, and the `Publisher`, `PublisherDeps`, `PriorThread`, and `ThreadAction` types; `createReviewApp` in `services/review-app/server.ts` wires `createPublisher` into dispatch, and `publishScored` consumes a scored `ReviewPipelineOutcome`.
- `services/review-app/review-pipeline.ts` exports `runReviewPipeline` and its input, dependency, and outcome types; `services/review-app/review-worker.ts` invokes it through `createWorkerServer` together with `runFixPipeline`.
- `services/review-app/repo-config.ts` exports `parseRepoConfig`, `effectiveMode`, `assertRepoBudgetsTighten`, `loadRepoConfigFromBase`, `RepoReviewConfig`, `ServerBudgets`, `SERVER_BUDGET_DEFAULTS`, `DEFAULT_REPO_CONFIG`, `REPO_CONFIG_PATH`, and `RepoConfigError`.
- `services/review-app/store.ts` exports `openReviewStore`, `ReviewStore`, `StoredDelivery`, `NewReviewJob`, `RecordDeliveryInput`, and `ESCALATION_DELIVERY_PREFIX`; it is used by `services/review-app/server.ts`, `services/review-app/reconcile.ts`, `services/review-app/webhook.ts`, `services/review-app/review-nodes.ts`, and `services/review-app/watchdog.ts`.
- `services/review-app/webhook.ts` exports `verifyWebhookSignature` and `handleWebhook`; `services/review-app/server.ts` routes `POST /github/webhook` to it.
- `services/review-app/sandbox.ts` exports `buildSandboxArgs` and `createSandboxRunner`; `services/review-app/scheduler.ts` exports `retryHoldMs` and `scheduleTick`; `services/review-app/review-nodes.ts` exports `detectNodeLog`, `reviewNodeSnapshot`, and `createReviewNodeService`; `services/review-app/watchdog.ts` exports `recordProposedNodeForHead`, `advanceNodeForWatchdog`, and `recordReconcilerRun`; `services/review-app/types.ts` exports `REVIEW_MODES`, `ReviewMode`, `JobState`, `ACTIVE_JOB_STATES`, `ReviewJob`, `InstallationRecord`, and `FIX_WITH_CLAUDE_ACTION_ID`.

## Contracts

- `services/review-app/publish.ts` truncates check and review text at 65,535 bytes, sends annotations in batches of 50, adopts a check run only when name, `external_id = job:<​jobId>`, and optional app id match, adopts a prior review only on the same commit containing the summary marker, derives inline comments only for findings fully inside parsed diff hunks, and excludes keys already left in prior threads.
- Advisory conclusions in `toCheckRunOutput` are `action_required` when blocking questions exist and otherwise `neutral`; non-advisory conclusions are `success` only for `isFive`, otherwise `action_required` or `failure`. The fix action is added only when not advisory, mode is `fix` or `merge`, `fork === false`, and the result is below 5.
- `planThreadReconciliation` skips resolved threads, leaves foreign threads, resolves refuted or absent keys, reposts outdated current threads, and leaves current non-outdated threads.
- `services/review-app/repo-config.ts` returns defaults for a null file, throws `RepoConfigError` for invalid JSON, non-object values, unknown keys, invalid types, empty or oversized arrays, invalid modes or models, and numeric bounds above the supplied ceilings; `loadRepoConfigFromBase` throws for an empty base ref and reads only `.ultrathink/review.json` at that ref.
- `services/review-app/review-pipeline.ts` returns typed `failed` outcomes for empty or oversize diffs, Ember errors, and grounding failure, and returns `scored` only after grounding, gauntlet execution, confidence scoring, and artifact construction.
- `services/review-app/webhook.ts` returns 404 when off or lacking a webhook secret, 415 for non-JSON content, 400 for missing delivery/event or malformed JSON, 413 over `maxBodyBytes`, 401 for a bad signature, 503 on store errors, 200 for duplicates, and 202 otherwise; fix clicks require the configured app id, `fix_with_claude`, `fix`/`merge` mode, an active installation, same-repo head identity, `gate_ready` state, and a non-null score below 5.
- `services/review-app/store.ts` runs `PRAGMA quick_check` before migrations, enforces one active job per PR with a partial unique index, supersedes active jobs when inserting a different head, counts attempts per claim stage, and records review nodes only as exact append-only extensions of stored transitions.

## Connections

- `services/review-app/publish.ts` depends on `../../src/review/confidence-score.ts`, `../../src/review/artifact-store.ts`, `./app-auth.ts`, `./github-client.ts`, `./review-pipeline.ts`, and `./types.ts`.
- `services/review-app/review-pipeline.ts` depends on artifact, calibration, confidence-score, finding-card, Ember, routing, prover, adversary, completer, and redaction modules under `../../src/`.
- `services/review-app/server.ts` composes config, store, token broker, GitHub client, ingestion, dispatch, publisher, merge, work-order, escalation, KB-pack, and review-node services; `services/review-app/reconcile.ts` composes config, token broker, GitHub client, ingestion, store, and watchdog run recording.
- `services/review-app/review-worker.ts` depends on Muse completers and coder, review model resolution, OpenRouter selection, the review and fix pipelines, the sandbox runner, and the worker protocol.

## Review notes

- Check changes to conclusion, annotation, truncation, and batching logic in `services/review-app/publish.ts` against both advisory and non-advisory modes, and verify thread actions, review adoption, and the 422 retry that recreates a review without comments.
- Check repo-config ceiling changes in `services/review-app/repo-config.ts` for every numeric field and for the model fallback de-duplication rule.
- Check pipeline changes for the empty-diff distinction, diff-byte limit, grounding failure, gauntlet budget, and the mapping from gauntlet findings back to stable keys.
- Check store changes for transaction boundaries, lease reclaim by stage, `transitionJobIf` fencing, emission reclaim windows, and review-node rejection on shorter or divergent histories.
- Check webhook changes for event/action coverage, installation status handling, draft handling, check-suite requeueing, requested-action identity checks, and duplicate-delivery completion of `fix.requested`.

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
- `services/review-app/watchdog.ts`
- `services/review-app/webhook.ts`
