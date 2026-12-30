<!-- openwiki:v1 {"module":"src/kb (7/7)","sourcesHash":"45bcf4ee806db22eb57b7ec8af385dc60d8f9021f83142713f4a4f2fabb03542","sourceSha":"2c2a32670c43c92e011796ebf63b1034da7f3930","sources":["src/kb/ping-queue.ts","src/kb/ping-receiver.ts","src/kb/read-interface.ts","src/kb/reingest.ts","src/kb/status-view.ts"]} -->
# src/kb (7/7)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/kb` handles merge-ping ingestion, read-only KB querying, full re-ingestion, and generation status reporting.

## Interface

`src/kb/ping-queue.ts` exports `pingQueuePaths`, `loadQueue`, `enqueuePing`, `recordLastApplied`, `markRecords`, `planDrain`, `NonceLedger`, `pingHealth`, and types `PingStatus`, `QueueRecord`, `LastApplied`, `EnqueueResult`, `QueueView`, `PingDrainPlan`, `PingHealth`. `src/kb/ping-receiver.ts` calls `enqueuePing`, `NonceLedger`, `pingHealth`, and `pingQueuePaths`; it exports `startPingReceiver`, `pingReceiverConfigFromEnv`, `PingReceiverOptions`, and `PingReceiverHandle`. `src/kb/read-interface.ts` exports `KB_READ_INTERFACE_VERSION` (`"1.0.0"`), `KB_READ_MAX_HITS` (`25`), `queryKb`, `kbConnection`, `KbFreshness`, `KbQueryResult`, `KbConnection`, and `KbReadDeps`. `src/kb/reingest.ts` exports `parseGenerationStatus`, `parseInstanceRepository`, `createInstanceClient`, `orderProjects`, `runReingest`, and related project, client, manifest, and dependency types. `src/kb/status-view.ts` exports `buildStatusView`, `currentBundlePath`, `currentBundlePathForVerify`, `StatusView`, and `StatusViewOptions`.

## Contracts

In `src/kb/ping-queue.ts`, `enqueuePing` returns `duplicate` without appending when `repo + mergeSha` exists with any status except `failed`; a `failed` key can be appended again. `loadQueue` collapses `queue.jsonl` last-write-wins per key, preserves first-seen order, skips unparseable lines and records lacking string `repo`/`mergeSha`. `markRecords` appends only for existing keys whose status changes. `NonceLedger` retains at most 4096 `repo|nonce` entries, discarding oldest first. `recordLastApplied` and `NonceLedger.persist` write via temporary file plus rename in the same directory.

In `src/kb/ping-receiver.ts`, `POST /kb/ping` rejects oversized bodies with 413, malformed envelopes with 400, signature failures with 401, timestamp skew over the limit with 408, and nonce replays with 409; duplicates return 200 `{"status":"duplicate"}` and new pings return 200 `{"status":"queued"}` after recording the nonce and invoking the kick. `GET /kb/ping/health` returns `pingHealth`; other methods or paths return 404. Body reading enforces the byte cap while streaming, a per-request timeout (default 5,000 ms), and a shared buffered-bytes budget that aborts the largest in-progress read.

In `src/kb/read-interface.ts`, `queryKb` clamps `limit` to 1–25 (default 8), keeps only pages with score > 0 sorted descending, and truncates sanitized excerpts to 400 characters. A null snapshot yields `freshness.status: "missing"` with empty hits from `queryKb` and `connected: false` from `kbConnection`; `staleFetch`, `truncated`, or a verdict other than `"fresh"` maps to `"stale"`.

In `src/kb/reingest.ts`, `runReingest` resolves the generation provider and validates manifest entries (org/name form, non-empty `gitUrl`, no duplicate repos) before triggering generation, throwing on those failures. Per-project submission, generation, sync, and gate failures are recorded in the returned `ReingestManifest` with `swapped: false`. Swap requires zero failures, all projects completed, a second gate pass matching the first on `proseCjk` and `pages`, and no symlinks among store, beside, and previous paths; a failed swap attempts to restore the previous store.

In `src/kb/status-view.ts`, `buildStatusView` returns null when no generation pointer exists. Lag is computed only when a repo root and a 40-hex repo head are available. `currentBundlePath` returns null for missing, non-live, or unverified current entries; `currentBundlePathForVerify` omits the liveness and verification checks. Markdown output escapes or strips newlines, control characters, and Markdown-significant characters from pointer and manifest strings, and echoes `"<​unsafe>"` for non-canonical bundle names.

## Connections

`src/kb/ping-queue.ts` depends on `node:fs` and `node:path` and on types from `src/kb/ping-envelope.ts`. `src/kb/ping-receiver.ts` depends on `Bun.serve`, `notifyDaemon` from `src/kb/daemon.ts`, envelope validation and signature helpers from `src/kb/ping-envelope.ts`, and the queue module. `src/kb/read-interface.ts` depends on `loadWiki`, `topicTerms`, `scorePage`, and `sanitizeUntrusted` from `src/wiki/query.ts`. `src/kb/reingest.ts` depends on `resolveIngestGenerationProvider` from `src/kb/generation-provider.ts`, `evaluateGate` and `scanStore` from `src/kb/language-gate.ts`, and `syncAllKb` and `kbRepoSubdir` from `src/kb/lifecycle.ts`. `src/kb/status-view.ts` depends on `node:child_process` for git commands and on `src/kb/drift.ts` and `src/kb/generations.ts`.

## Review notes

Check that changes to `src/kb/ping-queue.ts` preserve the duplicate-without-write path, the `failed`-only re-enqueue exception, last-write-wins collapsing, and the 4096-entry nonce trim. In `src/kb/ping-receiver.ts`, verify the rejection ordering and status codes, that the nonce is recorded only after a successful enqueue, and that body size, timeout, and shared-budget limits still apply to chunked bodies. In `src/kb/read-interface.ts`, verify hit clamping, score filtering, excerpt sanitization, and the `fresh`/`stale`/`missing` mapping. In `src/kb/reingest.ts`, verify provider resolution precedes any submission, triggered projects require two consecutive `completed` reads, the beside store is cleared before sync, and the re-gate, symlink refusal, and swap rollback still hold. In `src/kb/status-view.ts`, verify SHA validation before any git range argument, the distinction between `currentBundlePath` and `currentBundlePathForVerify`, and Markdown escaping of untrusted metadata.

<!-- openwiki:generated -->

## Used by

- `scripts/kb-ping.ts`
- `src/claude/hook.ts`
- `src/claude/output.ts`
- `src/claude/state.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-ui.ts`
- `src/host/omp.ts`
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
