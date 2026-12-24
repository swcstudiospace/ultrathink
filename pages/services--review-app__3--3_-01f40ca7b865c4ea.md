<!-- openwiki:v1 {"module":"services/review-app (3/3)","sourcesHash":"82e964b5c77e7a4b6fb23f85b4b1ef23b686eed5b03adaaa5c1502299ad123ec","sourceSha":"cadc01fe66a4639ad4e84a52a565c769e1e61757","sources":["services/review-app/server.ts","services/review-app/store.ts","services/review-app/types.ts","services/review-app/webhook.ts","services/review-app/work-orders.ts","services/review-app/worker-protocol.ts"]} -->
# services/review-app (3/3)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase is the review control-plane entrypoint, durable store, GitHub webhook ingress, session-lane work-order emission, worker socket protocol, and shared types for `services/review-app`.

## Interface

- `services/review-app/server.ts` exports `ReviewApp`, `ReviewAppDeps`, and `createReviewApp(deps)`, whose `fetch` dispatches the enumerated routes and whose `close()` closes the store; its main block runs `Bun.serve` on `config.host`/`config.port` and starts interval timers for ingestion, dispatch, merge (mode `merge`), and work-order/KB-pack services (modes `fix`/`merge`) when a token broker exists.
- `services/review-app/store.ts` exports `openReviewStore(dbPath)`, `ReviewStore`, `NewReviewJob`, `StoredDelivery`, `RecordDeliveryInput`, `WorkOrderEmission`, and `KbPackEmission`; `openReviewStore` is called by the `server.ts` main block, and `ReviewStore` methods are called by `server.ts`, `webhook.ts`, and `work-orders.ts`.
- `services/review-app/types.ts` exports `REVIEW_MODES`, `ReviewMode`, `JobState`, `ACTIVE_JOB_STATES`, `ReviewJob`, `InstallationRecord`, and `FIX_WITH_CLAUDE_ACTION_ID`.
- `services/review-app/webhook.ts` exports `verifyWebhookSignature(secret, rawBody, signatureHeader)` and `handleWebhook(req, deps)`; the latter is called by `createReviewApp` for `POST /github/webhook`.
- `services/review-app/work-orders.ts` exports `MUSE_VERDICT_CHECK_NAME`, `WONDER_LABEL`, `WORK_ORDER_LABEL`, `ENGINE_LABEL`, `WorkOrder`, `WorkOrderTriggerKind`, `parseWorkOrderMarker(text)`, `workOrderIdFor(dedupeKey)`, `fallbackIssueBody(order, orderId)`, `WorkOrderSummary`, `WorkOrderServiceDeps`, and `createWorkOrderService(deps).runOnce(limit?)`; `createWorkOrderService` is constructed in `server.ts`.
- `services/review-app/worker-protocol.ts` exports `WORKER_PROTOCOL_VERSION`, `WorkerModelSelection`, `WorkerReviewRequest`, `WorkerFixRequest`, `WorkerRequest`, `WorkerServer`, `parseWorkerRequest(line)`, `createWorkerServer(deps)`, `dispatchReviewJob(input)`, and `dispatchFixJob(input)`.

## Contracts

- `server.ts` `fetch` returns 503 for `/healthz` when `store.quickCheck()` is not ok or `store.ping()` is false, 500 `metrics_unreadable` when metric payload construction throws, 400 `unknown_app` for an unrecognised manifest `app` param, and 404 `not_found` for any method/path outside `GET /healthz`, `GET /metrics`, `GET /metrics/weekly`, `GET /github/manifest/start`, `GET /github/manifest/callback`, `GET /github/setup`, and `POST /github/webhook`.
- `store.ts` runs `PRAGMA quick_check(10)` before `MIGRATIONS` in `openReviewStore` and throws `QuickCheckError` unchanged on failure, otherwise wrapping errors as `openReviewStore: <​name>`; `recordDelivery` is one immediate transaction that returns `{duplicate:true}` and changes nothing for a known `delivery_id`, supersedes the PR's `ACTIVE_JOB_STATES` jobs on a new head, and returns the existing job id for a known `(repo_id, pr_number, head_sha, round)`; the partial unique index enforces at most one active job per `(repo_id, pr_number)`.
- `store.ts` claim methods (`claimNextJob`, `claimReviewingJob`, `claimGateReadyJob`) select the oldest candidate, exclude `excludeIds`, increment `attempts`, set lease fields, and append `lease.acquired` in one immediate transaction; `transitionJobIf` returns false without writes when state or `leaseOwner` does not match; `consumeManifestState` returns true exactly once for an unexpired, unused hash; emission claims return false unless newly inserted, stale `pending`, or `failed` inside the caller-supplied retry/give-up windows.
- `webhook.ts` `handleWebhook` returns 404 when `mode === "off"` or no `webhookSecret`, 415 for non-JSON content type, 400 for missing delivery/event headers or non-object JSON, 413 when the body exceeds `config.maxBodyBytes`, 401 when `verifyWebhookSignature` fails (HMAC-SHA256, `sha256=` prefix, 64-hex, `timingSafeEqual`), 503 on any store exception, 200 `{status:"duplicate"}` for a recorded duplicate, otherwise 202; only `pull_request` actions `opened`/`synchronize`/`reopened`/`ready_for_review` on active installations derive jobs, drafts are recorded without a job except `ready_for_review`, and a `check_run` `requested_action` derives a `round+1` job only for `FIX_WITH_CLAUDE_ACTION_ID`, matching `config.appId`, mode `fix`/`merge`, `gate_ready` state, non-null score below 5, and same-repo head.
- `work-orders.ts` `runOnce` baselines all pre-existing deliveries as scanned on first tick, scans up to `limit` (default 25) unscanned deliveries oldest-first, records each scan in a `finally` block, catches per-delivery and per-retry errors into `log`, and returns `{scanned, candidates, emitted, duplicates, refused, failed}`; `parseWorkOrderMarker` returns undefined for missing markers, malformed JSON, wrong `engine`, bad repo shape, invalid `ref`/`trigger.kind`/`requester`/`head_sha`.
- `worker-protocol.ts` caps messages at 16 MiB, requires `version === 1`, `type` `review`/`fix`, non-empty `id`/`jobId`, object `input`, and trimmed non-empty `model`/`fallbackModel` with no other keys; `dispatchWorkerJob` (default 900000 ms timeout) rejects on timeout, oversize response, mismatched response `id`, or `ok:false`.

## Connections

- `server.ts` imports from `src/review/calibration.ts` and `src/review/routing.ts` for metrics, and from sibling modules `app-auth.ts`, `config.ts`, `dispatch.ts`, `http.ts`, `github-client.ts`, `jobs.ts`, `publish.ts`, `manifest.ts`, `kb-packs.ts`, `merge.ts`, `store.ts`, `work-orders.ts`, and `webhook.ts`; it reads `review-metrics.jsonl` and `review-calibration.jsonl` from `config.stateDir`.
- `store.ts` depends on `bun:sqlite`, `node:crypto` `randomUUID`, `node:fs` `mkdirSync`, `node:path`, and `types.ts`.
- `webhook.ts` depends on `node:crypto`, `config.ts`, `http.ts`, `store.ts`, and `types.ts`.
- `work-orders.ts` depends on `node:crypto`, `node:fs`, `app-auth.ts`, `config.ts`, `github-client.ts`, and `store.ts`, and calls the Substrate MCP endpoint and GitHub API through injected `fetch`/`GitHubClient`.
- `worker-protocol.ts` depends on `node:fs`, `node:net`, `node:path`, `review-pipeline.ts`, and `fix-pipeline.ts`.

## Review notes

- Check route additions against the closed table in `server.ts` and the 404 fallthrough, and that new modes respect the `REVIEW_MODES` ordering and timer gating by `config.mode`.
- Check any new `JobState` against `ACTIVE_JOB_STATES`, the partial unique index, and every claim query's state/lease predicates in `store.ts`.
- Check webhook changes keep signature verification over raw bytes before JSON parsing, preserve the 200/202/503 distinction, and keep delivery-plus-job-plus-`fix.requested` atomic inside `recordDelivery`.
- Check work-order changes keep dedupe keys, `workOrderIdFor` derivation, baseline watermarking, and the substrate-then-issue emission order consistent between scan and retry paths.
- Check protocol changes keep version, size cap, response-id matching, and `modelSelection` shape validation aligned on both client and server sides of `worker-protocol.ts`.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/server.ts`
- `services/review-app/store.ts`
- `services/review-app/types.ts`
- `services/review-app/webhook.ts`
- `services/review-app/work-orders.ts`
- `services/review-app/worker-protocol.ts`
