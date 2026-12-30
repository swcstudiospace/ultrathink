<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src (2/2)","sourcesHash":"7a64c3674f05cb64a3783b5e956f546290918f11f66286e90987d7213fc89352","sourceSha":"986c0f023b0a94150a9c50262d8c35cd9bca27e2","sources":["plugins/omp-token-opt/src/ledger.ts","plugins/omp-token-opt/src/normalize.ts","plugins/omp-token-opt/src/pointer.ts","plugins/omp-token-opt/src/redact.ts","plugins/omp-token-opt/src/refresh.ts","plugins/omp-token-opt/src/remote-sink.ts","plugins/omp-token-opt/src/shared-cache.ts","plugins/omp-token-opt/src/skim.ts"]} -->
# plugins/omp-token-opt/src (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `plugins/omp-token-opt/src` persists per-session token-savings and performance data, sanitizes tool output, and provides small fail-open helpers for caching, remote reporting, and source reduction.

## Interface

- `plugins/omp-token-opt/src/ledger.ts` exports `createLedger` (returning `Ledger` with `load`, `record`, `snapshot`, `notePerf`, `addProviderUsage`, `flush`, `droppedWrites`, `writesCompleted`, `loadedSessions`), `defaultTokenOptDir`, `isValidSessionId`, `isValidPoint`, `isValidSnapshot`, `releaseLock`, and types `SavingsSource`, `SavingsPoint`, `PerfFields`, `TokenSavingsSnapshot`, `LedgerDrop`, `LedgerReporter`, plus `LedgerReject`. Inside the file, `addProviderUsage` calls `notePerf`, and `record`/`notePerf` go through `commit`.
- `plugins/omp-token-opt/src/normalize.ts` exports `normalizeOutput`, `normalizeCheckedOutput` (returning `{text, sanitized}`), `escapeSequenceEndAt`, and `trimUnterminatedEscape`; `normalizeOutput` calls `normalizeCheckedOutput`.
- `plugins/omp-token-opt/src/pointer.ts` exports `GRAPH_POINTER` and `pointerFor(cwd, exists?)`.
- `plugins/omp-token-opt/src/redact.ts` exports `redactUrl` and `redactText`; `redactText` is called by `plugins/omp-token-opt/src/remote-sink.ts` when formatting its warning.
- `plugins/omp-token-opt/src/refresh.ts` exports `RefreshClock` and `createTrailingRefresh(read, minMs, clock?)`, returning a `(force?) => Promise<​void>` function.
- `plugins/omp-token-opt/src/remote-sink.ts` exports `SinkRow`, `RemoteSinkOptions`, `RemoteSink`, and `createRemoteSink`, returning `push`, `flush`, `close`, `stats`.
- `plugins/omp-token-opt/src/shared-cache.ts` exports `LeaseOutcome`, `SharedCache`, `SharedCacheOptions`, `ScopedKeyParts`, `createSharedCache`, and `scopedKey`.
- `plugins/omp-token-opt/src/skim.ts` exports `SkimArchive` (`remember`, `read`, `clear`, `size`) and `skimSource`.

## Contracts

- In `plugins/omp-token-opt/src/ledger.ts`, a snapshot is accepted only with `v: 1`, a valid session id (1–128 chars, no `/`, `\`, or NUL, not `.`, `..`, or `live`), non-negative safe-integer totals with `savedTokens =[redacted] baselineTokens - currentTokens`, at most 200 points each satisfying `saved === baseline - current`, optional perf fields as non-negative safe integers (`cacheHitPct ≤ 100`; `prefixChanged`, `toolsChanged`, `graphReady ≤ 1`), and point-window sums not exceeding the totals. `record`, `notePerf`, `addProviderUsage`, and `load` throw `LedgerReject` on invalid input; `createLedger` throws it for a non-positive or non-safe-integer `maxPendingSessions`. A missing snapshot file reads as absent; an unreadable or invalid one is renamed to `<​file>.corrupt.<​ms>.<​seq>` where possible, warned once via `process.emitWarning` with code `TOKEN_OPT_LEDGER`, and read as absent. Writes hold `.lock` via exclusive create, time out after 500 ms with `LedgerReject`, break locks whose owner pid is dead or whose mtime is over 2,000 ms old, and `releaseLock` removes the lock only when the claimed file still carries the caller's token. With `asyncWrites`, dirty sessions beyond `maxPendingSessions` drop the oldest and increment the drop counter; `flush` drains dirty sessions and reports drops through the optional reporter.
- `plugins/omp-token-opt/src/normalize.ts` consumes ESC and C1 sequences with their bodies, drops other C0/C1/DEL controls except TAB/LF, folds CR, CRLF, U+2028, U+2029, U+0085, VT, and FF to LF, expands TAB to the next 8-cell stop using terminal-cell widths, strips format code points and variation selectors except U+200D between two emoji-capable code points and U+FE0F after an emoji-capable code point (or in a keycap sequence), drops lone surrogates, and wraps mixed strong-LTR/strong-RTL runs in directional isolates. `sanitized` is set when anything was stripped, folded, TAB-expanded, or direction-neutralized.
- `plugins/omp-token-opt/src/pointer.ts` returns `GRAPH_POINTER` only when `exists(join(cwd, "graphify-out", "graph.json"))` is true; a throwing `exists` yields `null`.
- `plugins/omp-token-opt/src/redact.ts`: `redactUrl` returns `"invalid-url"` when `new URL` throws and otherwise masks a non-empty password; `redactText` replaces every occurrence of each secret with `***`, longest first.
- `plugins/omp-token-opt/src/refresh.ts` runs at most one read at a time; non-forced calls inside `minMs` or during a flight are coalesced into one trailing timer read, and read rejections are swallowed in the stored in-flight promise.
- `plugins/omp-token-opt/src/remote-sink.ts` throws `RangeError` for a table name not matching `/^[a-z_][a-z0-9_]{0,62}$/`. `push` drops rows when closed or at `maxQueue`. Failed or timed-out remote writes spill the batch as JSONL to `fallbackPath`; spill failure counts rows as dropped. `close` stops accepting rows, races one flush plus in-flight work against `timeoutMs + 500`, then synchronously spills still-queued rows.
- `plugins/omp-token-opt/src/shared-cache.ts` throws `RangeError` from the factory for out-of-range `ttlSeconds`, `timeoutMs`, `breakerThreshold`, or `breakerCooldownMs`. After construction, `get` resolves `null` and `set` resolves as a no-op on disablement, closure, breaker-open, timeout, or error; `set` also skips values over 256 KiB. `acquire` resolves `"unavailable"` for a ttl outside 1–60,000 ms or any cache failure, `"held"` on a refused NX, and `"granted"` on `"OK"`. Consecutive failures open the breaker at the threshold for the cooldown, with one probe admitted after it.
- `plugins/omp-token-opt/src/skim.ts`: `skimSource` returns the input unchanged unless the path ends in `.ts/.tsx/.js/.jsx/.py/.go/.rs` without a `:`, the body exceeds 12,000 chars, and it is not a diff or bracketed-heading body; it then keeps up to 80 declaration-matching lines and returns the original if the result is not shorter. `SkimArchive` holds at most 8 bodies, evicting the oldest; `read` returns `null` for an unarchived path, `""` for a non-safe-integer or out-of-order range, and at most 200 lines.

## Connections

- `plugins/omp-token-opt/src/ledger.ts` depends on `node:fs`, `node:os`, and `node:path`, writes `<​sessionId>.json` and `live.json` under the configured dir (default `$HOME/.omp/agent/token-opt` or `homedir()`), and uses `Bun.sleepSync` in the lock retry loop.
- `plugins/omp-token-opt/src/remote-sink.ts` depends on `node:fs`, `node:fs/promises`, `node:path`, `Bun.SQL`, and `redactText` from `plugins/omp-token-opt/src/redact.ts`; its INSERT lists `ts, session_id, kind, source, field, baseline, current, saved, value` with 9 parameters per row in chunks of 1,000.
- `plugins/omp-token-opt/src/shared-cache.ts` depends on `Bun.RedisClient`, `Bun.CryptoHasher` (sha256 over a JSON array of tenant, repo, stamp, args), `Buffer.byteLength`, and `crypto.randomUUID` for lease values.
- `plugins/omp-token-opt/src/normalize.ts`, `plugins/omp-token-opt/src/pointer.ts`, `plugins/omp-token-opt/src/redact.ts`, `plugins/omp-token-opt/src/refresh.ts`, and `plugins/omp-token-opt/src/skim.ts` use only language/runtime facilities shown in the sources (`node:fs`/`node:path` in `pointer.ts`, `URL`, timers, and Unicode property regexes constructed at runtime with a `null` fallback).

## Review notes

- When adding a `PerfFields` key, check all four places in `plugins/omp-token-opt/src/ledger.ts` that must move together: `isValidSnapshot`, `PERF_KEYS` (typed `satisfies Record<​keyof PerfFields, true>`), `notePerf` validation, and the field assignment in `notePerf`.
- Check that any change to point trimming in `record` (200-point cap) still satisfies the window-sum check in `isValidSnapshot`, since truncated points keep cumulative totals.
- In the lock code, verify token comparison happens on the renamed claim file in both `breakStale` and `releaseLock`, and that `restoreClaim` uses `linkSync` rather than a rename that could overwrite a live lock.
- In `plugins/omp-token-opt/src/normalize.ts`, test changes against sequences aborted by ESC/C1/C0, ZWJ/FE0F adjacency across stripped marks, regional-indicator pairing, virama joins, and TAB stops after wide or zero-width code points, since column state (`prevCp`, `prevSignificantCp`, `afterZwj`, `afterVirama`, `unpairedRegionalIndicator`) is shared across those paths.
- In `plugins/omp-token-opt/src/remote-sink.ts` and `plugins/omp-token-opt/src/shared-cache.ts`, confirm warnings still carry no row content or URL: the sink passes its message through `redactText` with URL-derived secrets, and the cache warning includes only the error class name.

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
