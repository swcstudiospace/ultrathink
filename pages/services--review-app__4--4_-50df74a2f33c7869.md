<!-- openwiki:v1 {"module":"services/review-app (4/4)","sourcesHash":"c75b2fc70eb251a440228f9c2da32e3b7d56744832b25f87ddb420004fdb4fe2","sourceSha":"dd29c1dba2cfc8603705f219f6fbd6bda893da2a","sources":["services/review-app/webhook.ts","services/review-app/work-orders.ts","services/review-app/worker-protocol.ts"]} -->
# services/review-app (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `services/review-app` handles GitHub webhook ingress, converts stored deliveries into session-lane work orders, and defines the control-plane to review-worker socket protocol.

## Interface

`services/review-app/webhook.ts` exports `verifyWebhookSignature(secret, rawBody, signatureHeader)` and `handleWebhook(req, deps)` with `WebhookDeps { config, store, now? }`. `handleWebhook` is the single POST entry point; internal helpers derive pull-request jobs, locate check-run jobs, derive requested fix jobs, and repair a missing `fix.requested` event on duplicate delivery.

`services/review-app/work-orders.ts` exports `MUSE_VERDICT_CHECK_NAME`, `WONDER_LABEL`, `WORK_ORDER_LABEL`, `ENGINE_LABEL`, `parseWorkOrderMarker(text)`, `workOrderIdFor(dedupeKey)`, `fallbackIssueBody(order, orderId)`, the `WorkOrder`, `WorkOrderTriggerKind`, `WorkOrderServiceDeps`, and `WorkOrderService` types, and `createWorkOrderService(deps)` returning `{ runOnce(limit?), escalate(input), botToken(repo, role) }`.

`services/review-app/worker-protocol.ts` exports `WORKER_PROTOCOL_VERSION`, `WorkerModelSelection`, `WorkerReviewRequest`, `WorkerFixRequest`, `WorkerRequest`, `parseWorkerRequest(line)`, `createWorkerServer(deps)` returning `{ listen(), close() }`, `dispatchReviewJob(input)`, and `dispatchFixJob(input)`.

## Contracts

In `services/review-app/webhook.ts`, `handleWebhook` returns 404 when `config.mode === "off"` or no webhook secret is configured, 415 for a non-`application/json` content type, 400 for missing delivery/event headers or a non-object JSON body, 413 when the raw body exceeds `config.maxBodyBytes`, and 401 when `verifyWebhookSignature` fails, returning before any store call in those cases. `verifyWebhookSignature` requires a `sha256=` prefix and exactly 64 hex characters, then compares with `timingSafeEqual` after a length check. Store exceptions in the main dispatch are caught and returned as 503. A duplicate `recordDelivery` result returns 200; otherwise an accepted or ignored delivery returns 202 with `jobId` when present.

Pull-request jobs are derived only for actions `opened`, `synchronize`, `reopened`, and `ready_for_review`, only for a known active installation, and only when repository id, full name, PR number, and head SHA are present and well-formed; draft PRs produce no job except on `ready_for_review`. Check-run fix jobs require the configured app id, the `FIX_WITH_CLAUDE_ACTION_ID` identifier, mode `fix` or `merge`, a located job at `gate_ready` with `score !== null && score <​ 5`, an active installation, and a payload head repo name equal to the located job's repo name; a located job is found first via `external_id` `job:<​id>` only when its `headSha` matches, otherwise by repo, PR number, and head SHA. `check_suite` `completed` with a head SHA calls `store.requeueAwaitingCi`.

In `services/review-app/work-orders.ts`, `parseWorkOrderMarker` returns `undefined` for missing framing, invalid JSON, a non-`wonder` engine, a malformed `owner/repo` string, an invalid ref, an empty task or requester, an unknown trigger kind, or a malformed optional `head_sha`. Marked orders are detected only from `check_run` deliveries with action `created` or `completed`, check name `MUSE_VERDICT_CHECK_NAME`, app slug `muse-code-review`, and a delivery repository matching the order repo. Summons are detected only from `pull_request` `labeled` deliveries naming `WONDER_LABEL`, with a non-bot sender and complete repository, PR, head, and installation fields. Summons authorisation requires the repo owner login or collaborator permission `admin`, `write`, `maintain`, or `triage`; an inactive or missing installation is refused, and a thrown authorisation check is recorded as a failed emission for retry rather than a refusal. Emission claims one record per dedupe key via `claimWorkOrderEmission`, tries Substrate before the labelled-issue fallback, and `runOnce` baselines pre-existing deliveries on first run, scans unscanned deliveries, records each scan in a `finally` block, and then retries stale pending and due failed emissions.

In `services/review-app/worker-protocol.ts`, messages are single newline-delimited JSON lines capped at 16 MiB on encode, server read, and client read. `parseWorkerRequest` requires version `1`, type `review` or `fix`, non-empty string `id` and `jobId`, and a non-array object `input`; `modelSelection`, when present, may contain only non-empty trimmed `model` and `fallbackModel` strings. The server answers one request per connection, returns `fix_not_supported` as a successful outcome when no `runFix` is supplied, and maps handler or parse failures to `ok: false` with error `worker_failed`. Dispatch rejects on timeout (default 900,000 ms), abort, oversize response, mismatched response id, or `ok: false`.

## Connections

`services/review-app/webhook.ts` depends on `node:crypto`, `ReviewAppConfig` and `jsonResponse` from sibling modules, and the `ReviewStore`, `NewReviewJob`, `ReviewJob`, and `FIX_WITH_CLAUDE_ACTION_ID` types, calling store methods including `recordDelivery`, `getInstallation`, `getJob`, `listJobsForPr`, `listJobEvents`, `appendJobEvent`, `upsertInstallation`, `setInstallationRepositories`, `addInstallationRepositories`, `removeInstallationRepositories`, and `requeueAwaitingCi`.

`services/review-app/work-orders.ts` depends on `node:crypto`, `node:fs`, app-auth JWT and token-broker helpers, `ReviewAppConfig`, the GitHub client, and store emission and delivery methods; it reads the Muse Bot private key from `config.museBot.privateKeyPath` and calls the GitHub API base URL directly for bot installation lookup.

`services/review-app/worker-protocol.ts` depends on `node:fs`, `node:net`, and `node:path`, and on the `ReviewPipelineInput`/`ReviewPipelineOutcome` and `FixPipelineInput`/`FixPipelineOutcome` types; the server unlinks an existing socket path on `listen`, chmods the socket to `0o660`, and unlinks it on `close`.

## Review notes

Check that webhook signature verification always runs over the raw body bytes before JSON parsing, and that any new event or action is added to both the supported-event gate and its derivation branch. Check that new job-derivation branches preserve the installation, draft, head-SHA, and same-repo guards, and that `recordDelivery` still receives the delivery, status, job, and optional job event in one call. Check that changes to the marker format, check name, trigger kinds, or dedupe key stay consistent with the marker producer named in the source, and that `workOrderIdFor` remains derived only from the dedupe key. Check that summons changes preserve the three-way authorised/refused/unknown outcome and the baseline-before-scan ordering in `runOnce`. Check that protocol changes keep the version check, size cap, response-id match, and single-request-per-connection behaviour on both server and dispatch sides.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/webhook.ts`
- `services/review-app/work-orders.ts`
- `services/review-app/worker-protocol.ts`
