<!-- openwiki:v1 {"module":"services/review-app (3/4)","sourcesHash":"5eeaf2a7012c5b7f760504d1a8d1b02834bc35ff98c8a5a2b065ab182b838e17","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts","services/review-app/sandbox.ts","services/review-app/scheduler.ts","services/review-app/server.ts","services/review-app/store.ts","services/review-app/types.ts","services/review-app/webhook.ts"]} -->
# services/review-app (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the GitHub App control plane that ingests pull-request events, runs scored reviews in an isolated worker, and publishes results back to GitHub.

## Interface

- `services/review-app/types.ts` exports `REVIEW_MODES`/`ReviewMode`, `FIX_WITH_CLAUDE_ACTION_ID`, `JobState`, `ACTIVE_JOB_STATES`, `ReviewJob`, and `InstallationRecord`, shared by the other files shown.
- `services/review-app/store.ts` exports `openReviewStore`, the `ReviewStore` interface, `NewReviewJob`, `StoredDelivery`, `WorkOrderEmission`/`KbPackEmission`, `RecordDeliveryInput`, and `ESCALATION_DELIVERY_PREFIX`; `services/review-app/server.ts` and `services/review-app/reconcile.ts` call `openReviewStore`.
- `services/review-app/webhook.ts` exports `verifyWebhookSignature`, `WebhookDeps`, and `handleWebhook`; `createReviewApp` in `services/review-app/server.ts` calls `handleWebhook` for `POST /github/webhook`.
- `services/review-app/server.ts` exports `ReviewApp`, `ReviewAppDeps`, and `createReviewApp`; its main entry also constructs ingestion, dispatch, merge, work-order, escalation, and KB-pack services.
- `services/review-app/publish.ts` exports `extractFindingKey`, `demotionNotice`, `toCheckRunOutput`, `parseDiffHunks`, `toReviewComments`, `planThreadReconciliation`, `Publisher`/`PublisherDeps`/`createPublisher`, and `artifactHashOf`; `services/review-app/server.ts` constructs the publisher for dispatch with `advisory: false`.
- `services/review-app/review-pipeline.ts` exports `ReviewPipelineInput`, `ReviewPipelineDeps`, `ReviewPipelineOutcome`, and `runReviewPipeline`; `services/review-app/review-worker.ts` calls it over the worker socket and also calls `runFixPipeline`.
- `services/review-app/repo-config.ts` exports `REPO_CONFIG_PATH`, `ServerBudgets`/`SERVER_BUDGET_DEFAULTS`, `RepoConfigError`, `RepoReviewConfig`/`DEFAULT_REPO_CONFIG`, `parseRepoConfig`, `effectiveMode`, `assertRepoBudgetsTighten`, `BaseRefReader`, and `loadRepoConfigFromBase`.
- `services/review-app/sandbox.ts` exports `SandboxOptions`, `buildSandboxArgs`, and `createSandboxRunner`; `services/review-app/review-worker.ts` supplies the runner to review and fix pipelines.
- `services/review-app/scheduler.ts` exports `retryHoldMs`, `Schedule`, and `scheduleTick`; `services/review-app/server.ts` uses `scheduleTick` for its periodic services.

## Contracts

- `toCheckRunOutput` in `services/review-app/publish.ts` maps advisory results to `neutral` or `action_required`; non-advisory results map to `success` only when `result.isFive`, otherwise `action_required` with blocking questions or `failure`. The Fix with Muse action is added only for non-advisory, non-5/5 results in `fix`/`merge` mode with `fork === false`. Text is truncated at 65,535 characters, and check annotations are sent in batches of 50.
- `publishScored` adopts a check run by name, `external_id = job:<​jobId>`, and optional app id, adopts a prior review on the same commit containing the summary marker, retries a 422 review creation once with no inline comments, and calls `requireLive` before review creation and before each thread action. `planThreadReconciliation` skips resolved and foreign threads, resolves refuted or absent findings, reposts outdated present findings, and leaves current findings.
- `parseRepoConfig` in `services/review-app/repo-config.ts` returns defaults for `null`, rejects non-JSON, non-objects, unknown keys, invalid types, and bounds above the supplied ceilings, drops a fallback model equal to the primary, and validates budgets again via `assertRepoBudgetsTighten`. `loadRepoConfigFromBase` throws `RepoConfigError` for an empty base ref and reads only `REPO_CONFIG_PATH` at that ref.
- `runReviewPipeline` in `services/review-app/review-pipeline.ts` returns typed `failed` outcomes for empty diffs, oversize diffs, Ember transport or output errors, and grounding failures; a `scored` outcome is returned only after grounding, gauntlet, scoring, and artifact construction complete.
- `createSandboxRunner` in `services/review-app/sandbox.ts` caps captured output at 64 KiB, kills on timeout or abort with `SIGKILL`, and resolves spawn errors with `exitCode: null`. `buildSandboxArgs` builds a bubblewrap argv with `--clearenv`, network/pid/ipc/uts unsharing, `/usr` and the Bun directory read-only, and `/work` read-only unless `writableWork` is set.
- `scheduleTick` in `services/review-app/scheduler.ts` arms the next tick only after the previous settles, swallows errors from the error callback itself, and `stop()` aborts and returns the in-flight promise. `retryHoldMs` doubles from one minute to a fifteen-minute cap and honours a `GitHubApiError` retry hint up to one hour.
- `openReviewStore` in `services/review-app/store.ts` runs `PRAGMA quick_check` before migrations and throws on failure. `recordDelivery` is transactional and duplicate deliveries change nothing; inserting a derived job supersedes active jobs for the same PR, and a partial unique index enforces one active job per `(repo_id, pr_number)`. Claims are stage-specific (`queued`, `reviewing`, `gate_ready`), and `transitionJobIf` checks state, lease owner, and attempts before writing.
- `handleWebhook` in `services/review-app/webhook.ts` returns 404 when mode is `off` or no secret is configured, 415 for non-JSON, 400 for missing delivery/event headers or malformed JSON, 413 over `maxBodyBytes`, 401 for a bad `sha256=` HMAC, 200 for duplicates, 202 for accepted work, and 503 when the store write throws.

## Connections

- `services/review-app/publish.ts` depends on `../../src/review/confidence-score.ts`, `../../src/review/artifact-store.ts`, `./app-auth.ts`, `./github-client.ts`, `./review-pipeline.ts`, and `./types.ts`.
- `services/review-app/review-pipeline.ts` depends on `../../src/review/artifact-store.ts`, `calibration.ts`, `confidence-score.ts`, `finding-card.ts`, `muse-ember.ts`, `routing.ts`, `prover.ts`, `adversary.ts`, `../../src/muse/complete.ts`, and `../../src/redact.ts`.
- `services/review-app/review-worker.ts` depends on `../../src/muse/complete.ts`, `coder.ts`, `types.ts`, `../../src/review/openrouter.ts`, `./review-pipeline.ts`, `./fix-pipeline.ts`, `./sandbox.ts`, and `./worker-protocol.ts`.
- `services/review-app/server.ts` depends on `./app-auth.ts`, `./config.ts`, `./dispatch.ts`, `./escalation.ts`, `./http.ts`, `./github-client.ts`, `./jobs.ts`, `./publish.ts`, `./manifest.ts`, `./kb-packs.ts`, `./merge.ts`, `./scheduler.ts`, `./store.ts`, `./work-orders.ts`, and `./webhook.ts`, plus `../../src/review/calibration.ts` and `routing.ts`.
- `services/review-app/store.ts` uses `bun:sqlite`; `services/review-app/reconcile.ts` wires `./app-auth.ts`, `./config.ts`, `./github-client.ts`, `./jobs.ts`, and `./store.ts` as a oneshot main.

## Review notes

- Check that any new `ReviewMode` or `JobState` is handled in `services/review-app/types.ts`, the claim queries and active-state index in `services/review-app/store.ts`, and the mode gates in `services/review-app/publish.ts` and `services/review-app/webhook.ts`.
- Check idempotency paths together: check-run adoption, review adoption by commit plus marker, finding-key markers, delivery dedupe, and supersede behaviour in `services/review-app/store.ts`.
- Check failure paths return no score in `services/review-app/review-pipeline.ts`, surface as a failed check in `services/review-app/publish.ts`, and map to the documented HTTP statuses in `services/review-app/webhook.ts`.
- Check sandbox argv changes in `services/review-app/sandbox.ts` against both read-only review use and writable fix use in `services/review-app/review-worker.ts`.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/publish.ts`
- `services/review-app/reconcile.ts`
- `services/review-app/repo-config.ts`
- `services/review-app/review-pipeline.ts`
- `services/review-app/review-worker.ts`
- `services/review-app/sandbox.ts`
- `services/review-app/scheduler.ts`
- `services/review-app/server.ts`
- `services/review-app/store.ts`
- `services/review-app/types.ts`
- `services/review-app/webhook.ts`
