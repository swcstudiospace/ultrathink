<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src (1/2)","sourcesHash":"e501bdbdeec1fe876f16ec1beaab74e5f4f79f6a9405ff55f8532593b9cd2a24","sourceSha":"986c0f023b0a94150a9c50262d8c35cd9bca27e2","sources":["plugins/omp-token-opt/src/bounded-set.ts","plugins/omp-token-opt/src/budget.ts","plugins/omp-token-opt/src/compress.ts","plugins/omp-token-opt/src/core.ts","plugins/omp-token-opt/src/elide.ts","plugins/omp-token-opt/src/estimate.ts","plugins/omp-token-opt/src/flags.ts","plugins/omp-token-opt/src/graph.ts","plugins/omp-token-opt/src/index-test-helpers.ts","plugins/omp-token-opt/src/index.ts"]} -->
# plugins/omp-token-opt/src (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the token-optimisation logic for the omp plugin, including output shrinking, session budgeting, deduplication, blob elision, graph queries, and host-event handling.

## Interface

- `plugins/omp-token-opt/src/bounded-set.ts` exports `BoundedSet`, an LRU string set used by `plugins/omp-token-opt/src/core.ts` for seen-message, timing, dedupe, and span-provenance tracking.
- `plugins/omp-token-opt/src/budget.ts` exports `Tier`, `SessionBudget`, `parseSessionBudget`, `createSessionBudget`, and `capFor`; `core.ts` uses them for the optional session budget and output-cap tightening.
- `plugins/omp-token-opt/src/compress.ts` exports `DEFAULT_CAP`, `balanceDirectionalIsolates`, `headTail`, and `shrinkToolText`; `core.ts` and `plugins/omp-token-opt/src/elide.ts` use its cap and shrinking behaviour.
- `plugins/omp-token-opt/src/core.ts` exports `CoreDeps`, `TRUSTED_BIN_DIRS`, `SHELL_LIKE_TOOLS`, `COMMAND_FIELDS`, `KNOWN_NON_SHELL_TOOLS`, `isShellLikeTool`, `isKnownNonShellTool`, `isDelegationTool`, `commandFieldsOf`, `commandFieldOf`, `targetsPluginSource`, `isLikelyShellCall`, `shellCommandField`, `defaultRtkBinary`, `hasShellBreakout`, and `createTokenOpt`. `createTokenOpt(host, deps)` registers tools, commands, and event handlers on the supplied host.
- `plugins/omp-token-opt/src/elide.ts` exports `BLOB_MIN_CHARS`, `Elision`, and `elideBlobs`; `plugins/omp-token-opt/src/estimate.ts` exports `estimateTokens` and `formatTokens`; `plugins/omp-token-opt/src/flags.ts` exports `FLAG_NAMES`, `FlagName`, `Flags`, `FLAG_ENV`, `ALL_FLAGS_OFF`, and `readFlags`; `plugins/omp-token-opt/src/graph.ts` exports `GraphifyResult`, `setGraphifyBinForTests`, `graphStamp`, and `runGraphify`.
- `plugins/omp-token-opt/src/index.ts` default-exports `tokenOpt(pi)`, which calls `createTokenOpt(createOmpHost(pi), ompCoreDeps())`. `plugins/omp-token-opt/src/index-test-helpers.ts` exports test helpers including `mount`, `tempDir`, `useEnv`, `useHome`, `liveOf`, and `statusOf`.

## Contracts

- `BoundedSet` throws `RangeError` unless `max` is a safe integer in `[1, 1_000_000]`; `add` and `has` move a value to most-recent, and insertion beyond `max` deletes the oldest value.
- `parseSessionBudget` returns a positive safe integer only for an all-digits string, otherwise `null`. `createSessionBudget` throws `RangeError` for a non-positive or unsafe limit; `spend` ignores non-finite or negative input, tier is `minimal` at the limit and `tight` at 80%, and `events()` returns a copy capped at 50 entries. `capFor` returns the base cap for `normal`, half for `tight`, one fifth for `minimal`, floored at 200.
- `shrinkToolText` returns the input unchanged for empty/non-string input, text below the effective no-op threshold, detected editable source, or non-positive saving; exceptions are caught and return the unchanged result. `headTail` returns `""` for a non-positive/non-finite cap, floors fractional caps, and inserts an omitted-characters marker inside the cap when one fits.
- `elideBlobs` replaces only runs or wrapped blocks of at least 400 blob characters with at least 12 distinct characters, chunking markers to at most 200 lines and 6000 characters; otherwise it returns the input with `count: 0`.
- `readFlags` turns a flag on only for `1`, `true`, or `on` after trimming and lower-casing. `estimateTokens` is `ceil(length / 4)` for non-empty strings and 0 otherwise; `formatTokens` clamps negatives and non-finite values to 0.
- In `core.ts`, `createTokenOpt` gates registrations and handlers on `host.capabilities`; several handlers catch exceptions and return `undefined` or a fixed redacted text instead of propagating. `runGraphify` returns exit code 2 when `graph.json` is missing, 127 when the binary is missing, 124 on its 20-second timeout, and caches only successful, non-truncated, cacheable results.

## Connections

- `core.ts` depends on `bounded-set.ts`, `budget.ts`, `compress.ts`, `elide.ts`, `estimate.ts`, `flags.ts`, `graph.ts`, and imported modules `./normalize.ts`, `./skim.ts`, `./host/types.ts`, `./pointer.ts`, `./refresh.ts`, `./remote-sink.ts`, `./shared-cache.ts`, and `./ledger.ts`, whose contents are not shown here.
- `compress.ts` depends on `estimate.ts`; `elide.ts` depends on `compress.ts` for `DEFAULT_CAP`; `graph.ts` depends on the `LeaseOutcome` type from `./shared-cache.ts`.
- `core.ts` and `graph.ts` use Node built-ins (`node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`) and the global `Bun.spawn` / `Bun.which`; `index.ts` depends on `core.ts` and `./host/omp.ts`, whose contents are not shown here.

## Review notes

- Check LRU order, tier boundary arithmetic, and the 50-event and 4096-entry bounds when changing `bounded-set.ts` or `budget.ts`.
- Check surrogate, combining-mark, regional-indicator, ZWJ, and directional-isolate handling at every cut point when changing `compress.ts`, `core.ts` pre-capping, or `graph.ts` output truncation.
- Check tool-name and command-field classification, plugin-root targeting, trusted-binary resolution, and approval/fail-closed branches together when changing `core.ts`, since bindings share those exported sets and predicates.
- Check that ledger recording, budget spending, and sink pushes remain single-shot per emission when changing booking helpers in `core.ts`.
- Check cache-key stamp invalidation, L2 lease behaviour, and timeout/cap exit-code mapping when changing `graph.ts`; check marker line numbers and span chunking when changing `elide.ts`.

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
