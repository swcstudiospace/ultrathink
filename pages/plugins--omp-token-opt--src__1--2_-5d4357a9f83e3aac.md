<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src (1/2)","sourcesHash":"d1ceabdc539e63c126afb33a285351c499cdb9b977bec77b2743b428448b6717","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["plugins/omp-token-opt/src/bounded-set.ts","plugins/omp-token-opt/src/budget.ts","plugins/omp-token-opt/src/compress.ts","plugins/omp-token-opt/src/core.ts","plugins/omp-token-opt/src/elide.ts","plugins/omp-token-opt/src/estimate.ts","plugins/omp-token-opt/src/flags.ts","plugins/omp-token-opt/src/graph.ts","plugins/omp-token-opt/src/index-test-helpers.ts","plugins/omp-token-opt/src/index.ts"]} -->
# plugins/omp-token-opt/src (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `plugins/omp-token-opt/src` reduces tool-result and command token cost inside a host, with session accounting, guarded shell rewrites, and optional graph queries.

## Interface

- `plugins/omp-token-opt/src/index.ts`: default `tokenOpt(pi)` calls `createTokenOpt(createOmpHost(pi), ompCoreDeps())` from `plugins/omp-token-opt/src/core.ts` and `plugins/omp-token-opt/src/host/omp.ts` (not shown here).
- `plugins/omp-token-opt/src/core.ts`: `createTokenOpt(host, deps)` registers tools `graph_query`, `read_span`, `graph_path`, `graph_explain`, commands `token-status`/`token-opt`, and handlers for `sessionStart`, `sessionCompact`, `turnStart`, `toolCall`, `toolResult`, `messageEnd`, `providerRequest`, `agentStart`, `shutdown` subject to `host.capabilities`. Also exports `TRUSTED_BIN_DIRS`, `SHELL_LIKE_TOOLS`, `COMMAND_FIELDS`, `KNOWN_NON_SHELL_TOOLS`, `isShellLikeTool`, `isKnownNonShellTool`, `isDelegationTool`, `commandFieldsOf`, `commandFieldOf`, `targetsPluginSource`, `isLikelyShellCall`, `shellCommandField`, `defaultRtkBinary`, `hasShellBreakout`; `CoreDeps` allows replacing flags, `rtkExtensionPresent`, and `rtkBinary`.
- `plugins/omp-token-opt/src/bounded-set.ts`: `BoundedSet` with `add`, `has`, `size`.
- `plugins/omp-token-opt/src/budget.ts`: `Tier`, `SessionBudget`, `parseSessionBudget`, `createSessionBudget`, `capFor`.
- `plugins/omp-token-opt/src/compress.ts`: `DEFAULT_CAP` (6000), `balanceDirectionalIsolates`, `headTail`, `shrinkToolText`.
- `plugins/omp-token-opt/src/elide.ts`: `BLOB_MIN_CHARS` (400), `Elision`, `elideBlobs(text, key)`.
- `plugins/omp-token-opt/src/estimate.ts`: `estimateTokens`, `formatTokens`.
- `plugins/omp-token-opt/src/flags.ts`: `FLAG_NAMES`, `FlagName`, `Flags`, `FLAG_ENV`, `ALL_FLAGS_OFF`, `readFlags`.
- `plugins/omp-token-opt/src/graph.ts`: `GraphifyResult`, `graphStamp`, `runGraphify`, test-only `setGraphifyBinForTests`.
- `plugins/omp-token-opt/src/index-test-helpers.ts`: test types plus `cleanups`, `drainCleanups`, `tempDir`, `useHome`, `mount`, `liveOf`, `statusOf`.

## Contracts

- `BoundedSet` throws `RangeError` unless `max` is a safe integer in `[1, 1_000_000]`; `add`/`has` delete then re-insert the value, and `add` evicts the first (oldest) entry when size exceeds `max`.
- `parseSessionBudget` returns a positive safe integer only for a trimmed all-digit string, otherwise `null`. `createSessionBudget` throws `RangeError` for a non-positive or unsafe limit; `spend` counts non-finite or negative input as 0, tier is `minimal` at `used >= limit`, `tight` at `used * 5 >= limit * 4`, else `normal`, and `events()` returns a copy capped at 50 tier transitions. `capFor` returns `baseCap` for `normal`, otherwise `max(200, floor(baseCap/2))` for `tight` and `max(200, floor(baseCap/5))` for `minimal`.
- `shrinkToolText` catches internal errors and returns an unchanged result; invalid `cap` falls back to `DEFAULT_CAP`, non-string/empty input yields empty unchanged text, text below `min(4000, limit)` or matching its editable-source checks is unchanged, duplicate consecutive lines collapse to `line ×count`, longer text goes through `headTail` at 60/40 head/tail, and a result with `saved <​= 0` is discarded. `headTail` and `balanceDirectionalIsolates` adjust cuts around surrogate pairs, regional indicators, ZWJ extenders, and U+2066–U+2069 isolates, inserting `… omitted N chars …`.
- `estimateTokens` is `ceil(length/4)` for non-empty strings, else 0. `readFlags` turns a flag on only for trimmed case-insensitive `1`/`true`/`on`.
- In `plugins/omp-token-opt/src/core.ts`, `toolResult` returns `undefined` for errors, empty `texts`, or hosts without `rewriteToolResult`; repeated results over 200 chars per session/tool are replaced by a pointer via SHA-256 in a `BoundedSet(4096)`. `toolCall` rewrite requires `rewriteToolInput && spawnLocalPrograms`, accepts only exit-0 single-line `rtk ` output passing `hasShellBreakout`, and returns `{requiresApproval: true, dangerous: true}` copies for multi-field, delegation, plugin-source-targeting, non-string-command, already-`rtk`, or breakout cases.
- `elideBlobs` replaces single-line runs of 400+ blob characters or wrapped blocks totalling 400+ only when the run has at least 12 distinct characters, chunking markers to 200 lines and 6000 chars; `key` is invoked at most once. `runGraphify` spawns an argv array (never a shell string), caps stdout/stderr at 8000 bytes each, times out at 20s, caches only successful `query`/`path`/`explain` by cwd+args+graph stamp up to 32 entries, and returns exit 127/2/124/1 result objects for missing binary/graph/timeout/failure.

## Connections

- `plugins/omp-token-opt/src/core.ts` depends on `node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`, `Bun.spawn` (via `runRtkRaw`), and internal modules `bounded-set.ts`, `budget.ts`, `compress.ts`, `elide.ts`, `normalize.ts`, `estimate.ts`, `flags.ts`, `skim.ts`, `graph.ts`, `host/types.ts`, `pointer.ts`, `refresh.ts`, `remote-sink.ts`, `shared-cache.ts`, `ledger.ts`.
- `plugins/omp-token-opt/src/compress.ts` depends only on `estimate.ts`; `plugins/omp-token-opt/src/elide.ts` imports `DEFAULT_CAP` from `compress.ts`; `plugins/omp-token-opt/src/graph.ts` imports `node:fs`, `node:path`, `Bun.which`/`Bun.spawn`, and the `LeaseOutcome` type from `shared-cache.ts`.
- Environment inputs read in the shown code include `TOKEN_OPT_SESSION_TOKEN_BUDGET`, `TOKEN_OPT_GRAPH_BUDGET`, `TOKEN_OPT_RTK`, `TOKEN_OPT_TENANT`, `TOKEN_OPT_TIMESCALE_URL`, `TOKEN_OPT_SHARED_CACHE_URL`, and the `TOKEN_OPT_FF_*` names in `FLAG_ENV`.

## Review notes

- Check any change to caps and thresholds together: `DEFAULT_CAP`, `NOOP_UNDER`, `MIN_CAP`, `BLOB_MIN_CHARS`, `SEEN_MAX_ENTRIES` (4096), graph `CAP` (8000), and ledger/budget interaction through `capNow`, `spendBudget`, `bookTelescoped` in `core.ts`.
- Check that new tool/field spellings are handled in `SHELL_LIKE_TOOLS`, `COMMAND_FIELDS`, `isCommandFieldName`, `isWriteLikeTool`, and `targetsPluginSource` in `core.ts`, including separator/case variants and the plugin-root path resolution.
- Check failure paths remain distinct: several `core.ts` handlers swallow errors, `toolResult` substitutes `FAIL_CLOSED_TEXT` when normalization is on, and `rewriteWithRtk` distinguishes dangerous failures from missing/suppressed `rtk`.
- Check cache keys and invalidation: dedupe hashes include session and tool name, graph L1 keys include `graphStamp`, and `sessionCompact`/`sessionStart` clear `seenResults`.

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

- `plugins/omp-token-opt/src/bounded-set.ts`
- `plugins/omp-token-opt/src/budget.ts`
- `plugins/omp-token-opt/src/compress.ts`
- `plugins/omp-token-opt/src/core.ts`
- `plugins/omp-token-opt/src/elide.ts`
- `plugins/omp-token-opt/src/estimate.ts`
- `plugins/omp-token-opt/src/flags.ts`
- `plugins/omp-token-opt/src/graph.ts`
- `plugins/omp-token-opt/src/index-test-helpers.ts`
- `plugins/omp-token-opt/src/index.ts`
