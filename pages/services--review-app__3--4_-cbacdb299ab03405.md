<!-- openwiki:v1 {"module":"services/review-app (3/4)","sourcesHash":"54f950fe0911044254854146dd1b7af87482123c7adc3bfd019dfee0f64b5fd9","sourceSha":"3d76ff9657f9b1028cff2b62e805eb04b8089f62","sources":["services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-nodes.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts","services/review-app/sandbox.ts","services/review-app/scheduler.ts","services/review-app/server.ts","services/review-app/store.ts","services/review-app/types.ts","services/review-app/webhook.ts"]} -->
# services/review-app (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the GitHub App review control plane that queues pull-request reviews, runs scoring pipelines, publishes results to GitHub, and persists job state.

## Interface

- `services/review-app/publish.ts`: `createPublisher` returns `Publisher` (`startCheck`, `failCheck`, `publishScored`); pure planners `toCheckRunOutput`, `toReviewComments`, `parseDiffHunks`, `planThreadReconciliation`, `extractFindingKey`, `demotionNotice`, `artifactHashOf` are called by the publisher and tests without network access.
- `services/review-app/webhook.ts`: `handleWebhook` and `verifyWebhookSignature`, called by `services/review-app/server.ts` on `POST /github/webhook`.
- `services/review-app/server.ts`: `createReviewApp` returns a `fetch` handler for `/healthz`, `/metrics`, `/metrics/weekly`, `/github/manifest/start`, `/github/manifest/callback`, `/github/setup`, and `/github/webhook`; unknown routes return 404.
- `services/review-app/store.ts`: `openReviewStore` returns `ReviewStore` with job claiming, transitions, deliveries, installations, emissions, review nodes, and manifest states; consumed by webhook, dispatch, ingestion, and scanner services.
- `services/review-app/review-pipeline.ts`: `runReviewPipeline` returns a scored or failed `ReviewPipelineOutcome`, called by `services/review-app/review-worker.ts` over the worker socket. `services/review-app/repo-config.ts`: `parseRepoConfig`, `loadRepoConfigFromBase`, `effectiveMode`, `assertRepoBudgetsTighten`. `services/review-app/review-nodes.ts`: `createReviewNodeService`, `detectNodeLog`. `services/review-app/sandbox.ts`: `buildSandboxArgs`, `createSandboxRunner`. `services/review-app/scheduler.ts`: `retryHoldMs`, `scheduleTick`. `services/review-app/reconcile.ts` is a oneshot entrypoint that calls the ingestion service. `services/review-app/types.ts` defines `REVIEW_MODES`, `ReviewMode`, `JobState`, `ACTIVE_JOB_STATES`, `ReviewJob`, `InstallationRecord`, and `FIX_WITH_CLAUDE_ACTION_ID`.

## Contracts

- `services/review-app/publish.ts` truncates check and review text to 65,535 characters, batches annotations at 50 per request, and in advisory mode only emits `neutral` or `action_required`; non-advisory emits `success` only when `isFive`, otherwise `failure` or `action_required`. The Fix with Muse action is added only when not advisory, mode is `fix` or `merge`, `fork === false`, and the score is below 5.
- `services/review-app/publish.ts` anchors inline comments only when the finding range lies wholly inside a parsed diff hunk; other findings become summary-only. Thread reconciliation resolves refuted or absent keys, reposts outdated threads, and leaves resolved or foreign threads.
- `services/review-app/repo-config.ts` rejects invalid JSON, non-objects, unknown keys, wrong types, and bounds above ceilings with `RepoConfigError`; numeric bounds must be integers from 0 to the ceiling, `sensitiveGlobs` and `requiredChecks` are capped at 50, `testCommand` must be 1–16 non-empty strings, and `loadRepoConfigFromBase` throws on an empty base ref and otherwise reads only `REPO_CONFIG_PATH` at that ref.
- `services/review-app/webhook.ts` returns 404 when mode is `off` or no secret is configured, 415 for non-JSON content type, 400 for missing delivery/event headers or malformed payload, 413 above `maxBodyBytes`, 401 for a bad `sha256=` HMAC, 200 for duplicate deliveries, 503 on store failure, and 202 otherwise.
- `services/review-app/store.ts` enforces one active job per PR via a partial unique index, deduplicates deliveries by ID, claims jobs with per-stage attempt counts and leases, and records review nodes append-only: shorter or divergent snapshots are rejected, identical snapshots are unchanged.
- `services/review-app/review-pipeline.ts` returns a typed failure with no score for empty or oversize diffs, transport or model errors, and grounding failures. `services/review-app/scheduler.ts` never overlaps ticks and caps retry holds at 15 minutes, with GitHub retry hints capped at one hour.

## Connections

- `services/review-app/publish.ts` depends on `src/review/confidence-score.ts`, `src/review/artifact-store.ts`, `services/review-app/app-auth.ts`, `services/review-app/github-client.ts`, `services/review-app/review-pipeline.ts`, and `services/review-app/types.ts`.
- `services/review-app/review-pipeline.ts` wires `src/review/muse-ember.ts`, `src/review/finding-card.ts`, `src/review/routing.ts`, `src/review/prover.ts`, `src/review/confidence-score.ts`, `src/review/calibration.ts`, `src/review/artifact-store.ts`, and `src/redact.ts`.
- `services/review-app/server.ts` composes config, store, token broker, GitHub client, publisher, dispatch, merge, work-order, escalation, KB-pack, and review-node services; `services/review-app/review-worker.ts` builds completers from `src/muse/complete.ts`, `src/muse/coder.ts`, `src/muse/types.ts`, and `src/review/openrouter.ts` and runs pipelines via the sandbox runner.

## Review notes

- Check idempotency markers (`external_id = job:<​jobId>`, summary marker, finding-key marker) and adoption logic when changing publish or webhook flows, since retries must not duplicate checks, reviews, or threads.
- Check the fork, mode, advisory, and score gates together for any change to the Fix with Muse action in `services/review-app/publish.ts` and `services/review-app/webhook.ts`.
- Check that repo-config tightening, base-ref reading, and allowlisted model validation are not bypassed by new keys or defaults.
- Check lease fencing, `transitionJobIf` conditions, heartbeat attempt matching, and stage-specific reclaim queries when changing job lifecycle code.
- Check sandbox argv construction, output capping, timeout and abort handling, and writable-versus-read-only `/work` binding when changing witness execution.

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
