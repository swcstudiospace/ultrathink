<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src (2/2)","sourcesHash":"bf216afc77316a00e8bba11848dbb58d9b3ace1b0ba45dea66e0058b279c6706","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["plugins/omp-token-opt/src/ledger.ts","plugins/omp-token-opt/src/normalize.ts","plugins/omp-token-opt/src/pointer.ts","plugins/omp-token-opt/src/redact.ts","plugins/omp-token-opt/src/refresh.ts","plugins/omp-token-opt/src/remote-sink.ts","plugins/omp-token-opt/src/shared-cache.ts","plugins/omp-token-opt/src/skim.ts"]} -->
# plugins/omp-token-opt/src (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `plugins/omp-token-opt/src` persists token-savings data and provides output sanitising, redaction, refresh throttling, remote sinking, shared caching, and source skimming.

## Interface

- `plugins/omp-token-opt/src/ledger.ts` exports `SavingsSource`, `SavingsPoint`, `PerfFields`, `TokenSavingsSnapshot`, `LedgerReject`, `LedgerDrop`, `LedgerReporter`, `Ledger`, `defaultTokenOptDir`, `isValidSessionId`, `isValidPoint`, `isValidSnapshot`, `releaseLock`, and `createLedger`. `createLedger` returns `load`, `record`, `snapshot`, `notePerf`, `addProviderUsage`, `flush`, `droppedWrites`, `writesCompleted`, and `loadedSessions`.
- `plugins/omp-token-opt/src/normalize.ts` exports `escapeSequenceEndAt`, `trimUnterminatedEscape`, `normalizeCheckedOutput`, and `normalizeOutput`; the latter returns only the text from the former.
- `plugins/omp-token-opt/src/pointer.ts` exports `GRAPH_POINTER` and `pointerFor(cwd, exists?)`.
- `plugins/omp-token-opt/src/redact.ts` exports `redactUrl` and `redactText`. `plugins/omp-token-opt/src/remote-sink.ts` imports `redactText`.
- `plugins/omp-token-opt/src/refresh.ts` exports `RefreshClock` and `createTrailingRefresh`.
- `plugins/omp-token-opt/src/remote-sink.ts` exports `SinkRow`, `RemoteSinkOptions`, `RemoteSink`, and `createRemoteSink`.
- `plugins/omp-token-opt/src/shared-cache.ts` exports `LeaseOutcome`, `SharedCache`, `SharedCacheOptions`, `ScopedKeyParts`, `createSharedCache`, and `scopedKey`.
- `plugins/omp-token-opt/src/skim.ts` exports `createSkimArchive`, with `clear`, `size`, `remember`, and `read`, and `skimSource`.
- No callers outside these files are shown in the given source.

## Contracts

- In `plugins/omp-token-opt/src/ledger.ts`, `isValidSnapshot` requires `v: 1`, a valid session id, non-negative safe integers, `savedTokens =[redacted] baselineTokens - currentTokens`, at most 200 points, each point satisfying `saved === baseline - current`, window sums not exceeding totals, `cacheHitPct <​= 100`, and `prefixChanged`, `toolsChanged`, and `graphReady` at most `1`. `isValidSessionId` requires length 1–128 and rejects `/`, `\`, NUL, `.`, `..`, and `live`. `createLedger`, `load`, `record`, `notePerf`, and `addProviderUsage` throw `LedgerReject` on invalid inputs or failed snapshot invariants. Missing snapshot files read as absent; parse, non-ENOENT/ENOTDIR read, or validation failures rename the file to a `.corrupt.<​ms>.<​seq>` sibling when possible and emit a `TOKEN_OPT_LEDGER` warning. `record` keeps at most 200 points. `flush` returns a resolved promise.
- In `plugins/omp-token-opt/src/normalize.ts`, `normalizeCheckedOutput` consumes ESC and C1 sequences via its scanners, folds CR, CRLF, U+2028, U+2029, U+0085, VT, and FF to LF, expands TAB to the next 8-cell stop, drops other C0/C1/DEL controls, bidi controls, most format code points and variation selectors, and lone surrogates, and sets `sanitized` when it strips or folds beyond that handling. U+200D and U+FE0F are emitted only in the emoji/keycap cases tested in the code.
- `plugins/omp-token-opt/src/pointer.ts`: `pointerFor` returns `GRAPH_POINTER` only when `graphify-out/graph.json` exists under `cwd`; a throwing `exists` returns `null`.
- `plugins/omp-token-opt/src/redact.ts`: `redactUrl` returns `"invalid-url"` on parse failure and otherwise replaces a non-empty password; `redactText` replaces non-empty string secrets, longest first.
- `plugins/omp-token-opt/src/refresh.ts`: the returned function returns the in-flight promise, resolves immediately when throttled, or starts a read; `force` bypasses the time window but not an in-flight read.
- `plugins/omp-token-opt/src/remote-sink.ts`: `createRemoteSink` throws `RangeError` unless `table` matches `/^[a-z_][a-z0-9_]{0,62}$/`. `push` drops rows when closed or at `maxQueue`. `deliver` spills to the fallback JSONL on remote failure, timeout, or absent URL.
- `plugins/omp-token-opt/src/shared-cache.ts`: `createSharedCache` throws `RangeError` for out-of-range integer options. `get` resolves `null`, `set` is a no-op, and `acquire` resolves `"unavailable"` on disabled, closed, breaker-open, timeout, error, or out-of-range TTL paths shown; `set` skips values over 256 KiB.
- `plugins/omp-token-opt/src/skim.ts`: `skimSource` returns the original body for non-source extensions, paths containing `:`, bodies up to 12,000 chars, diff-like or bracketed bodies, no kept lines, or a non-shorter result. `read` returns `null` for unremembered paths and `""` for invalid ranges.

## Connections

- `plugins/omp-token-opt/src/ledger.ts` uses `node:fs`, `node:os`, `node:path`, `Bun.sleepSync`, timers, and `process.emitWarning`; it writes `<​sessionId>.json` and `live.json` under `defaultTokenOptDir()` or the supplied `dir`.
- `plugins/omp-token-opt/src/normalize.ts`, `plugins/omp-token-opt/src/redact.ts`, `plugins/omp-token-opt/src/refresh.ts`, and `plugins/omp-token-opt/src/skim.ts` have no imports in the given source; `redact.ts` uses the global `URL`.
- `plugins/omp-token-opt/src/pointer.ts` uses `node:fs` and `node:path`.
- `plugins/omp-token-opt/src/remote-sink.ts` uses `node:fs`, `node:fs/promises`, `node:path`, `Bun.SQL`, timers, and `./redact.ts`.
- `plugins/omp-token-opt/src/shared-cache.ts` uses `Bun.RedisClient`, `Bun.CryptoHasher`, `crypto.randomUUID`, `Buffer.byteLength`, timers, and `process.emitWarning`.

## Review notes

- Check that `PerfFields`, the `PERF_KEYS` table, `isValidSnapshot`, and `notePerf` in `plugins/omp-token-opt/src/ledger.ts` change together, and that lock acquisition, `breakStale`, `restoreClaim`, and `releaseLock` still compare token and inode before removal.
- Check async-ledger changes against `dirty` overflow, `remember` eviction protecting active and dirty sessions, and `droppedWrites`/`writesCompleted` accounting.
- In `plugins/omp-token-opt/src/normalize.ts`, check scanner end indices, `nextSignificantCp`, width calculation, and surplus-surrogate handling together; changes to one affect TAB columns and emoji preservation.
- In `plugins/omp-token-opt/src/remote-sink.ts` and `plugins/omp-token-opt/src/shared-cache.ts`, check that warnings and fallback paths still carry only the redacted or class-only information the code constructs.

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
