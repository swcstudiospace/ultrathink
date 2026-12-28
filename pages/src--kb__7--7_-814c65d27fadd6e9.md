<!-- openwiki:v1 {"module":"src/kb (7/7)","sourcesHash":"27ac9bef117e09cde5d213c7162d5f315d603fdf49993c154fcc6705234d496a","sourceSha":"815acf92bf8c19822b84e705141c06d361824d57","sources":["src/kb/ping-queue.ts","src/kb/ping-receiver.ts","src/kb/status-view.ts"]} -->
# src/kb (7/7)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/kb` receives signed merge pings, persists them in a deduplicating queue, and renders a read-only view of generation status.

## Interface

- `src/kb/ping-queue.ts` exports `pingQueuePaths`, `loadQueue`, `enqueuePing`, `recordLastApplied`, `markRecords`, `planDrain`, `NonceLedger`, and `pingHealth`, plus types `PingStatus`, `QueueRecord`, `LastApplied`, `EnqueueResult`, `QueueView`, `PingDrainPlan`, and `PingHealth`.
- `src/kb/ping-receiver.ts` exports `startPingReceiver` and `pingReceiverConfigFromEnv`, plus types `PingReceiverOptions` and `PingReceiverHandle`; internally its fetch handler calls `pingHealth`, `enqueuePing`, and `NonceLedger` from `src/kb/ping-queue.ts`.
- `src/kb/status-view.ts` exports `buildStatusView`, `currentBundlePathForVerify`, and `currentBundlePath`, plus types `StatusViewOptions` and `StatusView`.
- No external callers of these exports are shown in the given sources, except `src/kb/ping-receiver.ts` consuming `src/kb/ping-queue.ts`; the receiver defaults its kick to `notifyDaemon` imported from `src/kb/daemon.ts`.

## Contracts

- In `src/kb/ping-queue.ts`, `loadQueue` collapses `queue.jsonl` last-write-wins per `repo` + `mergeSha`, preserving first-seen key order; unreadable files yield no rows, unparseable lines are skipped, and rows without string `repo`/`mergeSha` are ignored.
- `enqueuePing` returns `duplicate` without appending when the key exists in any status except `failed`; a `failed` key is appended again as `queued`. `markRecords` appends updated copies only for existing keys whose status changes. `planDrain` returns `null` with no `queued` records, otherwise the newest `queued` record as `target` and all older ones as `coalesce`.
- `recordLastApplied` and `NonceLedger.persist` rewrite via a PID-suffixed temporary file plus rename in the same directory, removing the temporary file and rethrowing on error. `NonceLedger` keeps at most 4096 `repo|nonce` entries, discarding oldest first; stored rows longer than 260 characters or empty are ignored on load.
- In `src/kb/ping-receiver.ts`, the ping handler checks in order: body size (413), JSON parse and envelope shape (400), signature against current or previous secret (401), timestamp skew on both envelope `ts` and the timestamp header (408, missing header treated as infinite skew), nonce replay (409), then queue dedupe (200 `duplicate`) or acceptance (200 `queued`, nonce recorded and kick invoked only after a non-duplicate enqueue). Declared oversize bodies are rejected before reading; streamed bodies are aborted at the size cap, after the body timeout (408), or when the shared buffered-byte budget is exceeded by aborting the largest in-progress read. Unknown method/path pairs return 404; `GET /kb/ping/health` returns the health payload.
- In `src/kb/status-view.ts`, `buildStatusView` returns `null` only when the generation pointer is absent. Repository head and lag inputs must match `/^[0-9a-f]{40}$/`; lag is computed only when both a valid head and `repoRoot` are present, otherwise `null`. Bundle names that fail canonical path resolution are rendered as `<​unsafe>`, and rendered strings pass through `mdInline`, which collapses newlines, strips control and bidi/zero-width characters, and escapes Markdown and HTML metacharacters. `currentBundlePath` returns `null` on pointer-read failure, missing or non-live current entry, or failed `verifyBundle`; `currentBundlePathForVerify` applies only the pointer and canonical-path checks.

## Connections

- `src/kb/ping-queue.ts` depends on `node:fs` and `node:path`, and on `PingEnvelope`/`PingPrRef` types from `src/kb/ping-envelope.ts`.
- `src/kb/ping-receiver.ts` depends on `Bun.serve`, body/size/skew/header constants and signature/envelope validators from `src/kb/ping-envelope.ts`, `notifyDaemon` from `src/kb/daemon.ts`, and the queue module.
- `src/kb/status-view.ts` depends on `node:child_process` (`git rev-parse`/`rev-list`), `node:path`, and functions from `src/kb/drift.ts` and `src/kb/generations.ts`.
- All three files operate under a caller-supplied KB directory; the receiver resolves it from `ULTRATHINK_KB_DIR` with a `.ultrathink/kb` fallback in `pingReceiverConfigFromEnv`.

## Review notes

- Check any change to the dedupe key, the `failed`-only re-enqueue exception, or `markRecords` skipping same-status/missing keys, since queue replay behaviour depends on them.
- Check receiver check ordering and that nonce acceptance and the daemon kick still happen only after a non-duplicate enqueue; note the forwarded nonce header is not used by the handler, which checks `envelope.nonce`.
- Check changes to the shared buffered-byte budget, timeout mapping, and largest-read abort, which affect unauthenticated senders.
- Check `mdInline`, the SHA gates before `git` invocation, and the distinction between `currentBundlePathForVerify` and `currentBundlePath` when touching `src/kb/status-view.ts`.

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
- `src/kb/status-view.ts`
