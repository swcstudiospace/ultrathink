<!-- openwiki:v1 {"module":"src/kb (7/7)","sourcesHash":"72bb86b6087b4622efe5c3966819aa397f3096de52b22ce6404ba90e4fe1276f","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["src/kb/ping-queue.ts","src/kb/ping-receiver.ts","src/kb/read-interface.ts","src/kb/status-view.ts"]} -->
# src/kb (7/7)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase persists and receives KB merge pings, and provides read-only KB query and generation-status views.

## Interface

- `src/kb/ping-queue.ts` exports `pingQueuePaths`, `loadQueue`, `enqueuePing`, `recordLastApplied`, `markRecords`, `planDrain`, `NonceLedger`, and `pingHealth`, plus types `PingStatus`, `QueueRecord`, `LastApplied`, `EnqueueResult`, `QueueView`, `PingDrainPlan`, and `PingHealth`. Within the shown code, `src/kb/ping-receiver.ts` calls `enqueuePing`, `NonceLedger`, `pingHealth`, and `pingQueuePaths`.
- `src/kb/ping-receiver.ts` exports `startPingReceiver` and `pingReceiverConfigFromEnv`, with types `PingReceiverOptions` and `PingReceiverHandle`. `startPingReceiver` runs `Bun.serve` with a handler for `GET /kb/ping/health` and `POST /kb/ping`; other method/path combinations return `404 {"error":"not-found"}`.
- `src/kb/read-interface.ts` exports `KB_READ_INTERFACE_VERSION`, `KB_READ_MAX_HITS`, `queryKb`, `KbQueryResult`, and `KbReadDeps`. `queryKb({repoDir, topic, limit?, env?}, deps?)` returns provenance, freshness, and ranked hits; `deps.loadWiki` can replace the imported loader.
- `src/kb/status-view.ts` exports `buildStatusView`, `currentBundlePathForVerify`, and `currentBundlePath`, with types `StatusViewOptions` and `StatusView`. `buildStatusView(dir, opts?)` returns `{view, markdown}` or `null`.

## Contracts

- In `src/kb/ping-queue.ts`, `loadQueue` reads `queue.jsonl`, skips rows that are not objects with string `repo` and `mergeSha`, and collapses records last-write-wins by `repo` + `mergeSha` while preserving first-seen order. Missing or unparseable lines produce an empty or partial view rather than throwing in `readJsonl`.
- `enqueuePing` returns `{status:"duplicate", existingStatus}` without appending when the collapsed record for `repo + mergeSha` exists and is not `failed`; a `failed` key is appended again as `queued`. It copies `repo`, `mergeSha`, `baseSha`, `changedPaths ?? null`, optional `truncated:true`, `pr ?? null`, `runId`, `ts`, and `nonce`, and sets `status:"queued"` and `acceptedAt`.
- `markRecords` appends updated copies only for keys present in the ledger whose status changes; absent keys and same-status updates are skipped, and no file is written when nothing changes. Only supplied `acceptedGeneration`, `manifest`, and `error` fields overwrite the base record.
- `recordLastApplied` keeps a per-repo map in `last-applied.json`, ignoring stored entries without string `repo` and `lastAppliedSha`, and rewrites the file through a same-directory temporary file plus rename. `NonceLedger` stores `repo|nonce` strings, rejects exact repeats via `rejects`, caps the rolling ledger at 4096 entries, and rewrites the whole file atomically after trimming.
- `planDrain` returns `null` when a repo has no `queued` records; otherwise the last queued record in collapsed order is `target` and all earlier queued records are `coalesce`. `pingHealth` reports, per repo, the queued count, `lastApplied`, and `lastPing` taken from the last collapsed record regardless of its status.
- In `src/kb/ping-receiver.ts`, rejection order is: declared `Content-Length` over `KB_PING_MAX_BODY_BYTES` returns `413` before reading; bounded streaming returns `413` for over-cap bodies, `408` for timeout/abort of the reader, and `400` for a rejected read; then `handlePingBody` returns `413` for over-cap UTF-8 byte length, `400` for invalid JSON or `kbPingEnvelopeError`, `401` when neither current nor previous secret matches, `408` when body or timestamp-header skew exceeds `KB_PING_MAX_SKEW_SECONDS` or the header timestamp is missing/non-finite, and `409` when `nonceLedger.rejects(repo, envelope.nonce)` is true. Header `nonce` is extracted but the replay check and `accept` use `envelope.nonce`. A queue duplicate returns `200 {"status":"duplicate"}` without accepting the nonce or kicking; a new record accepts the nonce, calls `kick` (default `notifyDaemon`), and returns `200 {"status":"queued"}`. Each rejection path shown calls `log({event:"ping-reject", repo, code})`.
- The receiver also bounds unfinished bodies: a 5-second default per-body timeout and a shared buffered cap of `32 * KB_PING_MAX_BODY_BYTES`; when the cap is exceeded, the slot holding the most bytes is aborted. `startPingReceiver` defaults to hostname `127.0.0.1` and port `ULTRATHINK_KB_PING_PORT` or `5266`, with `maxRequestBodySize` set to twice the app cap.
- In `src/kb/read-interface.ts`, `queryKb` clamps `limit` to `1..KB_READ_MAX_HITS`, using `8` when the value is not a finite number. It keeps only pages with `scorePage(page, terms) > 0`, sorts descending by score, slices to the limit, and sets each excerpt to `sanitizeUntrusted(page.body).slice(0, 400)`. A `null` snapshot yields no hits, `repo` falls back to `input.repoDir`, and freshness status is `missing`; otherwise status is `stale` when `staleFetch`, `truncated`, or `verdict !== "fresh"`, else `fresh`.
- In `src/kb/status-view.ts`, `buildStatusView` returns `null` only when `readGenerationPointer` returns `null`; a thrown pointer error propagates. `bundleFile` is shown as `"<​unsafe>"` when `generationBundlePath` returns `null`. Repo head and lag are `null` unless the head is a 40-character lowercase hex string and, for lag, `repoRoot` is present and `git rev-list --count` succeeds with a non-negative integer. Markdown output passes pointer/manifest strings through `mdInline`, which collapses newlines, strips C0/C1 and selected Unicode controls, and escapes Markdown/HTML-sensitive characters. `currentBundlePathForVerify` returns the canonical current bundle path without calling `verifyBundle`, while `currentBundlePath` additionally requires a live entry and `verifyBundle(dir, generation).ok`.

## Connections

- `src/kb/ping-queue.ts` depends on `node:fs` and `node:path`, and on types from `src/kb/ping-envelope.ts`. Its on-disk layout under the given KB directory is `.kb-pings/queue.jsonl`, `.kb-pings/nonces.jsonl`, `.kb-pings/last-applied.json`, and `.kb-pings/incidents`.
- `src/kb/ping-receiver.ts` depends on `notifyDaemon` from `src/kb/daemon.ts`, constants and helpers from `src/kb/ping-envelope.ts`, the queue functions above, `Bun.serve`, and environment variables `ULTRATHINK_KB_DIR`, `ULTRATHINK_KB_PING_SECRET`, `ULTRATHINK_KB_PING_PREVIOUS_SECRET`, and `ULTRATHINK_KB_PING_PORT` in `pingReceiverConfigFromEnv`.
- `src/kb/read-interface.ts` depends on `loadWiki`, `sanitizeUntrusted`, `scorePage`, `topicTerms`, and `WikiSnapshot` from `src/wiki/query.ts`.
- `src/kb/status-view.ts` depends on `node:child_process` (`git -C <​repoRoot> ...`), `node:path`, drift helpers from `src/kb/drift.ts`, and generation helpers and types from `src/kb/generations.ts`.

## Review notes

- Check any change to dedupe or status transitions against the `failed`-only re-enqueue exception, last-write-wins collapse, and the no-write duplicate path in `src/kb/ping-queue.ts`; ordering changes in `planDrain` affect which SHA becomes the single drain target.
- Check receiver changes for check ordering: size limits and streaming aborts happen before JSON parsing, signature, freshness, nonce, and enqueue; nonce acceptance and the daemon kick happen only after a non-duplicate enqueue. Confirm the unused header-nonce path is intentional if envelope/header nonce handling changes.
- Check `NonceLedger` trimming and persistence together: in-memory `seen`/`order`, appended accepts, and atomic rewrites must stay consistent at the 4096-entry cap.
- Check `queryKb` changes for the score filter, descending sort, limit clamping, sanitizer-before-slice excerpt order, and the exact freshness mapping from snapshot fields.
- Check `status-view.ts` changes for SHA validation before any git range is built, the `"<​unsafe>"` bundle-name fallback, `mdInline` escaping, and the distinction between `currentBundlePathForVerify` (no integrity gate) and `currentBundlePath` (live entry plus `verifyBundle`).

<!-- openwiki:generated -->

## Used by

- `scripts/kb-ping.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/host/omp-lanes.ts`
- `src/recall/adapters.ts`
- `src/recall/engine.ts`
- `src/recall/explicit.ts`
- `src/recall/panel-model.ts`
- `src/recall/panel-render.ts`
- `src/recall/turn-panels.ts`
- `src/review/kb-context.ts`
- `src/uplift/commands.ts`

## Files

- `src/kb/ping-queue.ts`
- `src/kb/ping-receiver.ts`
- `src/kb/read-interface.ts`
- `src/kb/status-view.ts`
