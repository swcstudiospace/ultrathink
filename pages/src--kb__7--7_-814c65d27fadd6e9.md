<!-- openwiki:v1 {"module":"src/kb (7/7)","sourcesHash":"7c83e36707645f6af1992167c32b4c12401dee6f464b587cee5fa7291a1a2203","sourceSha":"41ebb1c1b8fb3272b52d80c085e4262fdd781794","sources":["src/kb/ping-queue.ts","src/kb/ping-receiver.ts","src/kb/read-interface.ts","src/kb/reingest.ts","src/kb/status-view.ts"]} -->
# src/kb (7/7)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides persisted ping ingestion, read-only querying, full re-ingestion, and generation status reporting for the knowledge base.

## Interface

`src/kb/ping-queue.ts` exports `pingQueuePaths`, `loadQueue`, `enqueuePing`, `recordLastApplied`, `markRecords`, `planDrain`, `pingHealth`, and `NonceLedger`, with types `PingStatus`, `QueueRecord`, `LastApplied`, `EnqueueResult`, `QueueView`, `PingDrainPlan`, and `PingHealth`. Within the given sources, `src/kb/ping-receiver.ts` calls `enqueuePing`, `NonceLedger`, `pingHealth`, and `pingQueuePaths`.

`src/kb/ping-receiver.ts` exports `startPingReceiver` and `pingReceiverConfigFromEnv`, with types `PingReceiverOptions` and `PingReceiverHandle`; no caller is shown in the given sources.

`src/kb/read-interface.ts` exports `KB_READ_INTERFACE_VERSION`, `KB_READ_MAX_HITS`, and `queryKb`, with types `KbQueryResult` and `KbReadDeps`; no caller is shown.

`src/kb/reingest.ts` exports `parseGenerationStatus`, `parseInstanceRepository`, `createInstanceClient`, `orderProjects`, and `runReingest`, with types `GenerationStatus`, `InstanceRepository`, `RepositorySubmission`, `InstanceClient`, `ReingestFetch`, `ReingestProject`, `ProjectGateDecision`, `ReingestManifest`, `ReingestDeps`, and `ReingestOptions`; no caller is shown.

`src/kb/status-view.ts` exports `buildStatusView`, `currentBundlePathForVerify`, and `currentBundlePath`, with types `StatusViewOptions` and `StatusView`; no caller is shown.

## Contracts

`src/kb/ping-queue.ts` collapses `queue.jsonl` last-write-wins by `repo` plus `mergeSha`, preserving first-seen order, and skips rows that fail JSON parsing or lack string `repo`/`mergeSha`. `enqueuePing` writes no record when that key exists with a status other than `failed`, returns `duplicate` with the existing status, and otherwise appends a `queued` record. `markRecords` ignores absent keys and no-change transitions, and appends updated copies rather than rewriting records. `recordLastApplied` and `NonceLedger.persist` replace files through a temporary file and rename in the same directory. `NonceLedger` keeps at most 4096 `repo|nonce` entries, dropping the oldest excess. `planDrain` returns `null` when nothing is `queued`, otherwise the newest queued record as `target` and older queued records as `coalesce`.

`src/kb/ping-receiver.ts` serves only `GET /kb/ping/health` and `POST /kb/ping`, returning 404 otherwise. For posts it returns 413 for declared or streamed bodies over `KB_PING_MAX_BODY_BYTES`, 408 for body timeout or timestamp skew, 400 for aborted bodies, malformed JSON, or envelope errors, 401 when neither current nor previous secret matches the signature, and 409 for a nonce already in the ledger. A duplicate enqueue returns 200 `duplicate` without recording the nonce or kicking; a new enqueue records the nonce, invokes `kick` or `notifyDaemon`, and returns 200 `queued`. Body reads time out after 5 seconds by default, and when concurrent held bytes exceed `32 * KB_PING_MAX_BODY_BYTES`, the read holding the most bytes is aborted.

`src/kb/read-interface.ts` clamps `limit` to 1–25, defaulting to 8, keeps only pages with score above 0, sorts by descending score, and truncates sanitized excerpts to 400 characters. A null snapshot produces `missing` freshness and no hits; `staleFetch`, `truncated`, or a verdict other than `fresh` produces `stale`.

`src/kb/reingest.ts` throws before generation for malformed `org/name` repos, empty `gitUrl`, or duplicate repos. Per-project submission, generation, sync, and gate failures are recorded in the manifest and prevent swapping. It swaps only when there are no failures and every ordered project completed, after re-running the gate and checking that gate counts are unchanged and none of store, beside, or previous paths is a symlink. On a swap exception after the live store was moved aside, it attempts to rename the previous store back.

`src/kb/status-view.ts` returns `null` from `buildStatusView` when no generation pointer exists. Lag is counted only when both heads match a 40-character lowercase hex pattern and a `repoRoot` is supplied. `currentBundlePath` returns `null` for unreadable pointers, missing or non-live current entries, or a failed `verifyBundle`; `currentBundlePathForVerify` omits the live-entry and bundle-verification checks.

## Connections

`src/kb/ping-queue.ts` uses Node `fs` and `path`, and imports types from `src/kb/ping-envelope.ts`. `src/kb/ping-receiver.ts` uses `Bun.serve`, imports envelope constants and validators from `src/kb/ping-envelope.ts`, and calls `notifyDaemon` from `src/kb/daemon.ts`. `src/kb/read-interface.ts` imports `loadWiki`, `sanitizeUntrusted`, `scorePage`, and `topicTerms` from `src/wiki/query.ts`. `src/kb/reingest.ts` imports the generation provider from `src/kb/generation-provider.ts`, gate functions from `src/kb/language-gate.ts`, sync functions from `src/kb/lifecycle.ts`, and `Run` from `src/ship/types.ts`. `src/kb/status-view.ts` uses `git` via `execFileSync` and imports from `src/kb/drift.ts` and `src/kb/generations.ts`.

## Review notes

Check changes to the dedupe key, status transitions, and append behaviour in `src/kb/ping-queue.ts`, because `loadQueue`, `enqueuePing`, and `markRecords` must agree on the collapsed record. Check the check ordering, byte and time bounds, and nonce-recording point in `src/kb/ping-receiver.ts`, since duplicate, replay, and rejection outcomes depend on it. Check freshness mapping and limit clamping in `src/kb/read-interface.ts` against the `WikiSnapshot` fields it reads. In `src/kb/reingest.ts`, check provider resolution, manifest validation, completion polling, beside-store clearing, gate re-checking, symlink rejection, and swap rollback as one sequence. In `src/kb/status-view.ts`, check SHA validation before git arguments, bundle-path canonicalisation, and Markdown escaping of pointer and manifest strings.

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
- `src/ship/trex/loop/kb-access.ts`
- `src/uplift/commands.ts`

## Files

- `src/kb/ping-queue.ts`
- `src/kb/ping-receiver.ts`
- `src/kb/read-interface.ts`
- `src/kb/reingest.ts`
- `src/kb/status-view.ts`
