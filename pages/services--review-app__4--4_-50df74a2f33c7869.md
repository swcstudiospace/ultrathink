<!-- openwiki:v1 {"module":"services/review-app (4/4)","sourcesHash":"5862a0caa6a1f1d2979de44d7f313e5fa9e9a7e4256665441842ae0952c1e1a5","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["services/review-app/work-orders.ts","services/review-app/worker-protocol.ts"]} -->
# services/review-app (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase emits Session Lane work orders from stored webhook deliveries and defines the newline-delimited protocol between the control plane and the review worker.

## Interface

- In `services/review-app/work-orders.ts`: `MUSE_VERDICT_CHECK_NAME`, `WONDER_LABEL`, `WORK_ORDER_LABEL`, and `ENGINE_LABEL` are exported constants; `parseWorkOrderMarker(text)`, `workOrderIdFor(dedupeKey)`, and `fallbackIssueBody(order, orderId)` are exported functions; `WorkOrderTriggerKind`, `WorkOrder`, `WorkOrderServiceDeps`, and `WorkOrderService` are exported types.
- `createWorkOrderService(deps)` returns `runOnce(limit?)`, `escalate({order, dedupeKey, repoId})`, and `botToken(repo, "escalationReceipt")`. Within the file, `runOnce` calls candidate detection, processing, and retry; `escalate` calls the same processing path and then reads the stored emission.
- In `services/review-app/worker-protocol.ts`: `WORKER_PROTOCOL_VERSION`, `WorkerModelSelection`, `WorkerReviewRequest`, `WorkerFixRequest`, `WorkerRequest`, and `WorkerServer` are exported; `parseWorkerRequest(line)` validates a request line; `createWorkerServer({socketPath, runReview, runFix?})` returns `listen()`/`close()` and invokes the supplied pipeline functions; `dispatchReviewJob(...)` and `dispatchFixJob(...)` wrap the shared socket dispatch. No external callers are shown in the given source.

## Contracts

- `parseWorkOrderMarker` returns `undefined` unless the first `` marker contains JSON with `engine: "wonder"`, an `owner/repo` string, a positive-integer `pull_request`/`issue` ref, a non-empty `task` and `requester`, a `trigger.kind` in the six listed kinds, and, if present, a 7–64 hex-character `head_sha` and object `trigger.evidence`.
- Marked orders are accepted only from `check_run` `created`/`completed` deliveries whose check name equals `MUSE_VERDICT_CHECK_NAME`, whose app slug is `muse-code-review`, and whose marker repo equals the delivery repository `full_name`. Summons orders are accepted only from `pull_request` `labeled` deliveries for `WONDER_LABEL` with complete sender, repository, PR head, and installation fields, and are rejected in code when the sender type is `Bot` or the login ends with `[bot]`.
- Summons authorisation returns `authorised` for the repo owner or for collaborator permission `admin`, `write`, `maintain`, or `triage`; `refused` for a missing/inactive stored installation or any other permission; `unknown` when token minting or the permission call throws. `refused` is counted and not emitted; `unknown` is claimed and resolved as `failed` for later retry.
- `workOrderIdFor` is `wo-` plus the first 32 hex characters of the SHA-256 of the dedupe key. Emission tries Substrate first, treats a refusal containing `already names an order` as success with that id, then falls back to a labelled GitHub issue, adopting an existing issue found for the same order id before creating one. A 422 from label creation is tolerated; a 422 from issue creation is retried once with no labels.
- `runOnce` baselines unscanned deliveries once when the `baselined` state is absent, records a scan for each processed delivery in a `finally` block, and catches per-delivery and per-retry errors. Retry timing constants are 10 minutes for stale `pending`, 15 minutes for `failed`, and 24 hours give-up; Substrate calls use a 15-second `AbortSignal.timeout`.
- `services/review-app/worker-protocol.ts` caps messages at 16 MiB on encode, server read, and client read; requires `version: 1`, type `review` or `fix`, non-empty `id` and `jobId`, and an object `input`; and shape-checks optional `modelSelection` keys and non-empty trimmed values. The server answers one newline-terminated request per connection, returns `message_too_large`, `fix_not_supported`, or `worker_failed` in the shown error paths, and the client rejects on timeout (default 900,000 ms), abort, oversize, version/id mismatch, or `ok: false`.

## Connections

- `services/review-app/work-orders.ts` imports `node:crypto` and `node:fs`, `createAppJwt`/`createTokenBroker` from `services/review-app/app-auth.ts`, `ReviewAppConfig` from `services/review-app/config.ts`, `GitHubApiError`/`GitHubClient` from `services/review-app/github-client.ts`, and store types plus `ESCALATION_DELIVERY_PREFIX` from `services/review-app/store.ts`. It calls store methods for baselining, scanning, installation lookup, emission claim/resolve, and retry listing; GitHub methods for collaborator permission, work-order issue search, label creation, and issue creation; and `fetch` for the configured Substrate URL and for `[link removed]`.
- `services/review-app/worker-protocol.ts` imports `node:fs`, `node:net`, and `node:path`, and imports only types from `services/review-app/review-pipeline.ts` and `services/review-app/fix-pipeline.ts`.

## Review notes

- Check changes to marker framing, check name, label names, trigger kinds, or `WorkOrder` fields against the twin code paths named in the source, and against `parseWorkOrderMarker` validation.
- Check that any change to dedupe, claim/resolve, or retry timing preserves the deterministic order id and the pending/failed windows; verify the `refused` versus `unknown` summons paths separately.
- Check fallback issue behaviour for existing-issue adoption and both 422 paths, and confirm errors still resolve a claimed emission rather than leaving it pending.
- Check worker-protocol changes for version handling, the 16 MiB cap on both sides, response id matching, and socket file creation, permissions (`0o660`), and removal on listen/close.

<!-- openwiki:generated -->

## Used by

- `src/kb/github-source.ts`

## Files

- `services/review-app/work-orders.ts`
- `services/review-app/worker-protocol.ts`
