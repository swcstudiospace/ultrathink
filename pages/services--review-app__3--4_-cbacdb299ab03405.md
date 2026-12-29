<!-- openwiki:v1 {"module":"services/review-app (3/4)","sourcesHash":"cecaede25a81001f3889d4965b314f62db7eef04e6945a8d5f3f5d8c6ca68544","sourceSha":"dd29c1dba2cfc8603705f219f6fbd6bda893da2a","sources":["services/review-app/publish.ts","services/review-app/reconcile.ts","services/review-app/repo-config.ts","services/review-app/review-nodes.ts","services/review-app/review-pipeline.ts","services/review-app/review-worker.ts","services/review-app/sandbox.ts","services/review-app/scheduler.ts","services/review-app/server.ts","services/review-app/store.ts","services/review-app/types.ts","services/review-app/watchdog.ts"]} -->
# services/review-app (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the review control plane that runs the canonical review pipeline, publishes its score to GitHub, and persists jobs, deliveries, and review-node history.

## Interface

- `services/review-app/publish.ts`: `createPublisher` returns `Publisher` (`startCheck`, `failCheck`, `publishScored`); pure helpers `toCheckRunOutput`, `toReviewComments`, `parseDiffHunks`, `planThreadReconciliation`, `extractFindingKey`, `demotionNotice`, and `artifactHashOf` are exported for testing. Called from `services/review-app/server.ts` via `createPublisher`.
- `services/review-app/review-pipeline.ts`: `runReviewPipeline(input, deps)` returns `ReviewPipelineOutcome` — `scored` with `ConfidenceScoreResult`, `ReviewArtifact`, tier, and gauntlet summary, or `failed` with a `ReviewFailureClass`. Called by `services/review-app/review-worker.ts`.
- `services/review-app/repo-config.ts`: `REPO_CONFIG_PATH`, `SERVER_BUDGET_DEFAULTS`, `DEFAULT_REPO_CONFIG`, `RepoConfigError`, `parseRepoConfig`, `effectiveMode`, `assertRepoBudgetsTighten`, and `loadRepoConfigFromBase(reader, baseRef, ceilings)`.
- `services/review-app/store.ts`: `openReviewStore(dbPath)` returns the `ReviewStore` interface (installations, deliveries, jobs, emissions, review nodes, manifest states, worker results). Used by `services/review-app/server.ts` and `services/review-app/reconcile.ts`.
- `services/review-app/review-nodes.ts`: `detectNodeLog`, `reviewNodeSnapshot`, `createReviewNodeService(...).runOnce(limit?)`. `services/review-app/watchdog.ts`: `recordProposedNodeForHead`, `advanceNodeForWatchdog`, `recordReconcilerRun`. `services/review-app/sandbox.ts`: `buildSandboxArgs`, `createSandboxRunner`. `services/review-app/scheduler.ts`: `retryHoldMs`, `scheduleTick`. `services/review-app/types.ts`: `REVIEW_MODES`, `FIX_WITH_CLAUDE_ACTION_ID`, `JobState`, `ACTIVE_JOB_STATES`, `ReviewJob`, `InstallationRecord`.
- `services/review-app/server.ts`: `createReviewApp(deps).fetch/close`; `services/review-app/reconcile.ts` and `services/review-app/review-worker.ts` export nothing and run only under `import.meta.main`.

## Contracts

- Publishing is idempotent in `services/review-app/publish.ts`: check runs are adopted by name `ULTRATHINK_CHECK_NAME`, `external_id = job:<​jobId>`, and optional `appId` match; reviews are adopted by `commitId === headSha` plus `SUMMARY_MARKER`; inline comments carry `` and threads in `leave` state are excluded from reposting. Text is truncated to 65,535 chars; annotations are sent in batches of 50.
- `toCheckRunOutput` maps advisory mode to `neutral`/`action_required` only, and non-advisory to `success` only when `result.isFive`. The Fix with Muse action is emitted only when non-advisory, mode is `fix`/`merge`, `fork === false`, and score is below 5. A 422 from review creation retries once with `comments: []`; other errors propagate. `requireLive`, when supplied, is invoked before review creation, the 422 retry, and each thread action.
- `parseDiffHunks`/`toReviewComments` only anchor comments whose full line range lies inside a `+++ b/` hunk; others become `summaryOnlyKeys`. `planThreadReconciliation` skips resolved and foreign threads, resolves refuted or absent keys, reposts outdated present keys, and leaves current keys.
- `services/review-app/repo-config.ts` rejects non-JSON, non-object, unknown keys, and out-of-range values with `RepoConfigError`; numeric bounds must be integers within server ceilings, globs/checks are capped at 50, `testCommand` at 16 entries. `loadRepoConfigFromBase` trims and requires a non-empty base ref and reads only `REPO_CONFIG_PATH` at that ref. `effectiveMode` returns `off` when disabled and otherwise the lower of server mode and `modeCeiling` by `REVIEW_MODES` index.
- `services/review-app/review-pipeline.ts` returns no score on empty diff, oversize diff (`MAX_EMBER_DIFF_BYTES`), Ember transport/model errors, or grounding failure; failure detail is redacted, whitespace-collapsed, and capped at 300 chars.
- `services/review-app/store.ts` runs `PRAGMA quick_check` before migrations and throws on failure. `review_jobs` has a unique `(repo_id, pr_number, head_sha, round)` key and a partial unique index over `ACTIVE_JOB_STATES`; claims are stage-scoped (`ingestion`/`dispatch`/`merge`) with per-stage `attempts` reset. `recordReviewNode` accepts only exact extensions of stored transitions, returning `recorded`/`unchanged`/`rejected`.
- `services/review-app/review-nodes.ts` baselines all stored deliveries on first tick and only records logs from `check_run` `created`/`completed` deliveries whose check name, app slug, repo, head SHA, and PR all match. `services/review-app/watchdog.ts` catches store/fold errors and returns `failed`/`record-rejected` outcomes rather than throwing; `recordReconcilerRun` keeps the last 20 runs.
- `services/review-app/sandbox.ts` builds a fixed bwrap argv (`--unshare-net/pid/ipc/uts`, `--clearenv`, tmpfs `/tmp`) and caps captured output at 64 KiB; timeout and abort both `SIGKILL` the child, and spawn errors resolve with `exitCode: null`. `services/review-app/scheduler.ts` arms the next tick only after the previous settles; `retryHoldMs` is exponential 1–15 min, raised to any GitHub retry hint capped at 1 hour.

## Connections

- `services/review-app/publish.ts` depends on `src/review/confidence-score.ts`, `src/review/artifact-store.ts`, `./app-auth.ts` (`TokenBroker`), `./github-client.ts`, `./review-pipeline.ts`, and `./types.ts`.
- `services/review-app/review-pipeline.ts` wires `src/review/muse-ember.ts`, `finding-card.ts`, `routing.ts`, `prover.ts`, `confidence-score.ts`, `artifact-store.ts`, `calibration.ts`, and `src/redact.ts`.
- `services/review-app/server.ts` composes config, store, token broker, GitHub client, ingestion, dispatch, publisher, merge, work orders, escalation, KB packs, and review nodes on `scheduleTick` intervals; `services/review-app/reconcile.ts` is a oneshot over the same store, broker, and ingestion service.
- `services/review-app/review-worker.ts` serves `runReviewPipeline`/`runFixPipeline` over a Unix socket, building completers per request from `src/muse/*` and `src/review/openrouter.ts`, with `createSandboxRunner` as the prover/fix runner.

## Review notes

- Check any change to conclusion or fix-action gating in `services/review-app/publish.ts` against advisory, `merge`, fork, and blocking-question combinations, and verify annotation batching above 50.
- Verify idempotency paths still adopt rather than duplicate on retry, and that `requireLive` is still called before each post-check write.
- For `services/review-app/repo-config.ts`, confirm new keys are added to the allowlist, validated, and cannot raise any bound above its ceiling.
- For `services/review-app/store.ts`, check lease reclaim, `transitionJobIf` fencing, supersede behaviour, and the append-only node prefix check; for `services/review-app/review-nodes.ts`, confirm baseline and repo/head/PR binding are unchanged.
- Confirm `services/review-app/sandbox.ts` argv changes keep the checkout read-only unless `writableWork` is set, and that pipeline failures in `services/review-app/review-pipeline.ts` still produce no score.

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
