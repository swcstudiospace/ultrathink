<!-- openwiki:v1 {"module":"services/review-app (3/3)","sourcesHash":"5b9be2a49b4c6ff7526eaa846f88d64622d1f53f3ce08b3f5a51d6ada7205e2b","sourceSha":"1a13e7252a511b0bb2dbd3568bd4f3b4941c9787","sources":["services/review-app/sandbox.ts","services/review-app/scheduler.ts","services/review-app/server.ts","services/review-app/store.ts","services/review-app/types.ts","services/review-app/webhook.ts","services/review-app/work-orders.ts","services/review-app/worker-protocol.ts"]} -->
# services/review-app (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/review-app` provides the review control plane's persistence, webhook ingress, HTTP entrypoint, background scheduling, sandboxed prover execution, worker transport, and work-order emission.

## Interface

- `services/review-app/types.ts` exports `REVIEW_MODES`, `ReviewMode`, `FIX_WITH_CLAUDE_ACTION_ID`, `JobState`, `ACTIVE_JOB_STATES`, `ReviewJob`, and `InstallationRecord`, shared by the other files shown.
- `services/review-app/store.ts` exports `NewReviewJob`, `StoredDelivery`, `KbPackEmission`, `WorkOrderEmission`, `RecordDeliveryInput`, `ReviewStore`, and `openReviewStore(dbPath)`, which returns the `ReviewStore` used by `services/review-app/server.ts`, `services/review-app/webhook.ts`, and `services/review-app/work-orders.ts`.
- `services/review-app/webhook.ts` exports `verifyWebhookSignature(secret, rawBody, signatureHeader)` and `handleWebhook(req, deps)`; `services/review-app/server.ts` calls the latter for `POST /github/webhook`.
- `services/review-app/server.ts` exports `ReviewApp`, `ReviewAppDeps`, and `createReviewApp(deps)`, returning `{ fetch, close }`; its `import.meta.main` block also wires `Bun.serve`, tick schedules, and signal handlers.
- `services/review-app/scheduler.ts` exports `retryHoldMs(attempts, error)`, `Schedule`, and `scheduleTick(tick, intervalMs, onError)`; `services/review-app/server.ts` uses `scheduleTick` for ingestion, dispatch, merge, work-order, and KB-pack ticks.
- `services/review-app/sandbox.ts` exports `SandboxOptions`, `buildSandboxArgs(command, opts)`, and `createSandboxRunner(opts)`, which returns a `ProverRunner` imported as a type from `src/review/prover.ts`.
- `services/review-app/worker-protocol.ts` exports `WORKER_PROTOCOL_VERSION`, `WorkerModelSelection`, `WorkerReviewRequest`, `WorkerFixRequest`, `WorkerRequest`, `parseWorkerRequest(line)`, `WorkerServer`, `createWorkerServer(deps)`, `dispatchReviewJob(input)`, and `dispatchFixJob(input)`.
- `services/review-app/work-orders.ts` exports `MUSE_VERDICT_CHECK_NAME`, `WONDER_LABEL`, `WORK_ORDER_LABEL`, `ENGINE_LABEL`, `WorkOrderTriggerKind`, `WorkOrder`, `parseWorkOrderMarker(text)`, `workOrderIdFor(dedupeKey)`, `fallbackIssueBody(order, orderId)`, `WorkOrderSummary`, `WorkOrderServiceDeps`, and `createWorkOrderService(deps)` returning `{ runOnce }`.

## Contracts

- `services/review-app/store.ts` opens `bun:sqlite` with WAL, `busy_timeout = 5000`, and foreign keys, runs `PRAGMA quick_check(10)` before migrations, and throws on failure; `recordDelivery` inserts delivery, derived job, and optional job event in one immediate transaction, returning `duplicate: true` without changes for a known `delivery_id`.
- The store enforces `UNIQUE (repo_id, pr_number, head_sha, round)` on `review_jobs` and a partial unique index over `ACTIVE_JOB_STATES` for one active job per `(repo_id, pr_number)`; a new head supersedes active jobs for that PR, while an already-known key returns the existing job id.
- Claims in `claimNextJob`, `claimReviewingJob`, and `claimGateReadyJob` select the oldest eligible ready job or an expired lease owned by the same `owner`, set `state = 'leased'`, increment `attempts` per `attempt_stage` (resetting to `1` on stage change), clear `held_until`, and append `lease.acquired` in the same transaction; `transitionJobIf` returns `false` without writing when state, lease owner, or attempts no longer match.
- `consumeManifestState` is single-use and expiry-checked in one `UPDATE ... WHERE used_at IS NULL AND expires_at > ?`; work-order and KB-pack emission claims insert `pending`, reclaim stale `pending` rows, and reclaim `failed` rows only inside the caller-supplied retry and give-up windows.
- `services/review-app/webhook.ts` returns `404` when `mode === "off"` or no webhook secret is set, `415` for non-JSON content type, `400` for missing delivery/event headers or malformed JSON, `413` when the body exceeds `config.maxBodyBytes`, `401` for a bad `sha256=` HMAC (compared with `timingSafeEqual` after a 64-hex check), `200` for a duplicate delivery, `202` for accepted or knowingly ignored deliveries, and `503` when the store write throws.
- PR jobs are derived only for `opened`, `synchronize`, `reopened`, and `ready_for_review`, only for a known active installation, and draft PRs return `recorded` unless the action is `ready_for_review`; `check_run` `requested_action` fix jobs additionally require the configured app id, `FIX_WITH_CLAUDE_ACTION_ID`, mode `fix` or `merge`, a `gate_ready` located job, `score <​ 5`, and payload-proven same-repo head identity.
- `services/review-app/sandbox.ts` builds a bwrap argv with `--die-with-parent`, `--unshare-net`, `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--unshare-user-try`, `--disable-userns`, `--clearenv`, only `HOME`, `PATH`, `CI`, and `LANG` set, tmpfs `/tmp`, read-only `/usr` and Bun directory binds, and the checkout bound at `/work` read-only unless `writableWork` is set; `createSandboxRunner` caps accumulated output at `64 * 1024` bytes, kills with `SIGKILL` on timeout or abort, and resolves spawn errors with `exitCode: null`.
- `services/review-app/scheduler.ts` computes `retryHoldMs` as exponential backoff from 60s capped at 15 minutes, raised to any `GitHubApiError.retryAfterMs` capped at 1 hour; `scheduleTick` arms the next timer only after the previous tick settles, swallows `onError` exceptions, and `stop()` aborts the signal and returns the in-flight promise.
- `services/review-app/worker-protocol.ts` caps one message at `16 * 1024 * 1024` bytes on encode, server read, and client read, requires `version === 1`, `type` of `review` or `fix`, non-empty `id` and `jobId`, an object `input`, and a `modelSelection` containing only non-empty trimmed `model`/`fallbackModel`; the client rejects on timeout (default 900000ms), abort, oversize, mismatched response id, or `ok: false`.
- `services/review-app/work-orders.ts` accepts a marked order only from a `check_run` delivery whose name equals `MUSE_VERDICT_CHECK_NAME`, whose app slug is `muse-code-review`, and whose marker passes `parseWorkOrderMarker` field checks; a summons requires a `labeled` PR delivery with `WONDER_LABEL`, a non-bot sender, and authorisation as repo owner or collaborator permission `admin`, `write`, `maintain`, or `triage`, with a transient check failure parked as a retryable `failed` emission rather than a refusal.

## Connections

- `services/review-app/server.ts` depends on sibling modules for config, token broker, GitHub client, dispatch, ingestion, publishing, manifest flow, merge, work orders, KB packs, and the store, plus `src/review/calibration.ts` and `src/review/routing.ts` for metrics; it reads `review-metrics.jsonl` and `review-calibration.jsonl` from `config.stateDir`.
- `services/review-app/webhook.ts` depends on `node:crypto`, `./config.ts`, `./http.ts`, `./store.ts`, and `./types.ts`; `services/review-app/work-orders.ts` depends on `./app-auth.ts`, `./github-client.ts`, `./config.ts`, and `./store.ts`, and calls the configured Substrate URL and GitHub API through injected or global `fetch`.
- `services/review-app/sandbox.ts` depends only on `node:child_process` and the `ProverRunner`/`ProverOutcome` types; `services/review-app/worker-protocol.ts` depends on `node:fs`, `node:net`, `node:path`, and the pipeline input/outcome types from `./review-pipeline.ts` and `./fix-pipeline.ts`.

## Review notes

- Check any change to `services/review-app/sandbox.ts` argv ordering, bind flags, `--clearenv`/`--setenv` set, or the `writableWork` branch, and check the output cap path where `Buffer.byteLength(next)` is compared but `next.slice(0, OUTPUT_CAP_BYTES)` slices by string index.
- Check `timedOut` derivation in `createSandboxRunner`, which compares elapsed time to `timeoutMs` and requires a non-zero close code, and confirm timer and abort-listener cleanup on both `error` and `close`.
- Check store changes against the partial unique index string built from `ACTIVE_JOB_STATES`, the stage-specific candidate query in `candidateFor`, `heartbeatJob` attempts matching, and the added-column migration transaction in `openReviewStore`.
- Check webhook changes for the literal event keys in `SUPPORTED_EVENTS` (including `installation_repositories`), status-code ordering before body parsing, and the duplicate-delivery path that calls `ensureRequestedFixEvent` only for `requested_action`.
- Check `services/review-app/work-orders.ts` marker parsing, dedupe keys, deterministic `workOrderIdFor`, baseline watermarking, scan marking in `finally`, and the substrate-then-issue fallback order; check `services/review-app/server.ts` route additions against the closed route table and the 20s drain race on shutdown.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/sandbox.ts`
- `services/review-app/scheduler.ts`
- `services/review-app/server.ts`
- `services/review-app/store.ts`
- `services/review-app/types.ts`
- `services/review-app/webhook.ts`
- `services/review-app/work-orders.ts`
- `services/review-app/worker-protocol.ts`
