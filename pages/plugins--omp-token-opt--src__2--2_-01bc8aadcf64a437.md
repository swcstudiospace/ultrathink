<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src (2/2)","sourcesHash":"bfc705992372046f57b44ee54d0e86af9208569b01ff6754ce705ab264036973","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["plugins/omp-token-opt/src/ledger.ts","plugins/omp-token-opt/src/normalize.ts","plugins/omp-token-opt/src/pointer.ts","plugins/omp-token-opt/src/redact.ts","plugins/omp-token-opt/src/refresh.ts","plugins/omp-token-opt/src/remote-sink.ts","plugins/omp-token-opt/src/shared-cache.ts","plugins/omp-token-opt/src/skim.ts"]} -->
# plugins/omp-token-opt/src (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides persistent token-savings accounting, tool-output normalisation, and optional caching, telemetry, and helper utilities for the omp-token-opt plugin.

## Interface

- `plugins/omp-token-opt/src/ledger.ts` exports `SavingsSource`, `SavingsPoint`, `PerfFields`, `TokenSavingsSnapshot`, `LedgerReject`, `LedgerDrop`, `LedgerReporter`, `Ledger`, `defaultTokenOptDir`, `isValidSessionId`, `isValidPoint`, `isValidSnapshot`, `releaseLock`, and `createLedger`. A `Ledger` exposes `load`, `record`, `snapshot`, `notePerf`, `addProviderUsage`, `flush`, `droppedWrites`, `writesCompleted`, and `loadedSessions`.
- `plugins/omp-token-opt/src/normalize.ts` exports `escapeSequenceEndAt`, `trimUnterminatedEscape`, `normalizeCheckedOutput`, and `normalizeOutput`; the latter returns only the text from the former.
- `plugins/omp-token-opt/src/pointer.ts` exports `GRAPH_POINTER` and `pointerFor`, which returns the pointer only when `graphify-out/graph.json` exists under the given directory.
- `plugins/omp-token-opt/src/redact.ts` exports `redactUrl` and `redactText`. `plugins/omp-token-opt/src/remote-sink.ts` imports `redactText`; no other cross-file calls are shown.
- `plugins/omp-token-opt/src/refresh.ts` exports `RefreshClock` and `createTrailingRefresh`, returning a optionally forced refresh function.
- `plugins/omp-token-opt/src/remote-sink.ts` exports `SinkRow`, `RemoteSinkOptions`, `RemoteSink`, and `createRemoteSink`, with `push`, `flush`, `close`, and `stats`.
- `plugins/omp-token-opt/src/shared-cache.ts` exports `LeaseOutcome`, `SharedCache`, `SharedCacheOptions`, `ScopedKeyParts`, `createSharedCache`, and `scopedKey`.
- `plugins/omp-token-opt/src/skim.ts` exports `clearSkimArchive`, `skimArchiveSize`, `rememberSkim`, `readSkimSpan`, and `skimSource`.

## Contracts

`plugins/omp-token-opt/src/ledger.ts` accepts only version `1` snapshots with a 1–128 character session ID excluding `/`, `\`, NUL, `.`, `..`, and `live`. Points and totals use non-negative safe integers, `saved` must equal `baseline - current`, points are capped at 200, window sums must not exceed snapshot totals, `cacheHitPct` is at most 100, and `prefixChanged`, `toolsChanged`, and `graphReady` are at most 1. Invalid sessions, points, performance fields, provider usage, `maxPendingSessions`, lock acquisition, or constructed snapshots throw `LedgerReject`. Missing snapshot files are absent; parse, read, or validation failures rename the file with a `.corrupt.` suffix when possible, emit `TOKEN_OPT_LEDGER`, and are read as absent. Lock acquisition retries for 500 ms, treats dead-owner or 2,000 ms-stale locks as breakable, and writes each snapshot to both `<​sessionId>.json` and `live.json`.

`createLedger` either writes synchronously or marks sessions dirty for asynchronous flushing. Dirty overflow drops the oldest pending session, while in-memory eviction excludes the active and dirty sessions. `record` retains at most 200 points and accumulates totals; `addProviderUsage` accumulates provider totals and derives `cacheHitPct`, using zero when its denominator is zero.

`plugins/omp-token-opt/src/normalize.ts` consumes escape and C1 sequences, drops specified controls and format code points, preserves only code-defined emoji uses of U+200D and U+FE0F, folds several line-break forms to LF, expands TAB to the next eight-cell stop, drops lone surrogates, and wraps mixed-direction strong runs in directional isolates.

`plugins/omp-token-opt/src/refresh.ts` permits one in-flight read, applies the minimum interval to non-forced calls, and schedules a trailing read after skipped calls. `plugins/omp-token-opt/src/remote-sink.ts` validates its table against a fixed pattern, drops rows when closed or at queue capacity, spills failed batches to JSONL, and counts timed-out remote writes separately as `maybeStored`. `plugins/omp-token-opt/src/shared-cache.ts` validates factory options with `RangeError`; after construction, failures in `get`, `set`, and `acquire` resolve as `null`, a no-op, or `unavailable`. It skips values over 256 KiB and accepts leases only from 1 to 60,000 ms.

`plugins/omp-token-opt/src/skim.ts` skims only named source extensions over 12,000 characters, keeps at most 80 matching declaration lines, archives at most eight originals, and serves at most 200 lines from an archived span.

## Connections

`plugins/omp-token-opt/src/ledger.ts` depends on `node:fs`, `node:os`, `node:path`, timers, and `Bun.sleepSync`. `plugins/omp-token-opt/src/pointer.ts` uses `node:fs` and `node:path`. `plugins/omp-token-opt/src/remote-sink.ts` uses synchronous and promise filesystem APIs, `node:path`, and `Bun.SQL`. `plugins/omp-token-opt/src/shared-cache.ts` uses `Bun.RedisClient`, `Bun.CryptoHasher`, and `crypto.randomUUID`. `plugins/omp-token-opt/src/normalize.ts`, `plugins/omp-token-opt/src/redact.ts`, `plugins/omp-token-opt/src/refresh.ts`, and `plugins/omp-token-opt/src/skim.ts` show no package imports.

## Review notes

Check that `PerfFields`, `PERF_KEYS`, snapshot validation, and `notePerf` remain aligned. Recheck lock ownership across stale-lock renaming and restoration, especially concurrent replacement. Verify asynchronous ledger drops update counters and reporter calls without changing in-memory state. For `plugins/omp-token-opt/src/normalize.ts`, test sequence aborts, surrogate boundaries, emoji joins, wide characters, TAB columns, and mixed-direction lines. For the sink and cache, verify timeout, fallback, breaker, close, and duplicate-on-replay behaviour.

<!-- openwiki:generated -->

## Used by

- `plugins/omp-token-opt/bench/blob-ab.ts`
- `plugins/omp-token-opt/bench/micro.ts`
- `plugins/omp-token-opt/bench/normalize-ab.ts`
- `plugins/omp-token-opt/bench/record-flags-off.ts`
- `plugins/omp-token-opt/bench/run.ts`
- `plugins/omp-token-opt/src/host/contract.ts`
- `plugins/omp-token-opt/src/host/fake-host.ts`
- `plugins/omp-token-opt/src/host/muse-cli.ts`
- `plugins/omp-token-opt/src/host/muse.ts`
- `plugins/omp-token-opt/src/host/omp.ts`
- `plugins/omp-token-opt/src/host/types.ts`

## Files

- `plugins/omp-token-opt/src/ledger.ts`
- `plugins/omp-token-opt/src/normalize.ts`
- `plugins/omp-token-opt/src/pointer.ts`
- `plugins/omp-token-opt/src/redact.ts`
- `plugins/omp-token-opt/src/refresh.ts`
- `plugins/omp-token-opt/src/remote-sink.ts`
- `plugins/omp-token-opt/src/shared-cache.ts`
- `plugins/omp-token-opt/src/skim.ts`
