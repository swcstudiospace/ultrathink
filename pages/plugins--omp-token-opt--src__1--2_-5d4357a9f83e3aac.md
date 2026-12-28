<!-- openwiki:v1 {"module":"plugins/omp-token-opt/src (1/2)","sourcesHash":"5139dd2b6c050b135fceec300a12007f802d55e2f2993997200742308964ae0b","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["plugins/omp-token-opt/src/bounded-set.ts","plugins/omp-token-opt/src/budget.ts","plugins/omp-token-opt/src/compress.ts","plugins/omp-token-opt/src/core.ts","plugins/omp-token-opt/src/elide.ts","plugins/omp-token-opt/src/estimate.ts","plugins/omp-token-opt/src/flags.ts","plugins/omp-token-opt/src/graph.ts","plugins/omp-token-opt/src/index-test-helpers.ts","plugins/omp-token-opt/src/index.ts"]} -->
# plugins/omp-token-opt/src (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements token-saving transformations, session accounting, and host wiring for the `omp-token-opt` plugin.

## Interface

- `plugins/omp-token-opt/src/bounded-set.ts` exports `BoundedSet`, an LRU string set used by `plugins/omp-token-opt/src/core.ts` for deduplication and message tracking.
- `plugins/omp-token-opt/src/budget.ts` exports `Tier`, `SessionBudget`, `parseSessionBudget`, `createSessionBudget`, and `capFor`; `core.ts` uses them to enforce session limits and derive output caps.
- `plugins/omp-token-opt/src/compress.ts` exports `DEFAULT_CAP`, `balanceDirectionalIsolates`, `headTail`, and `shrinkToolText`; `core.ts` and `plugins/omp-token-opt/src/elide.ts` use them for truncation and balancing.
- `plugins/omp-token-opt/src/core.ts` exports `CoreDeps`, `TRUSTED_BIN_DIRS`, `SHELL_LIKE_TOOLS`, `COMMAND_FIELDS`, `KNOWN_NON_SHELL_TOOLS`, `isShellLikeTool`, `isKnownNonShellTool`, `isDelegationTool`, `commandFieldsOf`, `commandFieldOf`, `targetsPluginSource`, `isLikelyShellCall`, `shellCommandField`, `defaultRtkBinary`, `hasShellBreakout`, and `createTokenOpt`. `createTokenOpt(host, deps)` registers tools, commands, and event handlers on the supplied `Host`.
- `plugins/omp-token-opt/src/elide.ts` exports `BLOB_MIN_CHARS`, `Elision`, and `elideBlobs`; `core.ts` calls `elideBlobs` for non-`read` results when enabled.
- `plugins/omp-token-opt/src/estimate.ts` exports `estimateTokens` and `formatTokens`.
- `plugins/omp-token-opt/src/flags.ts` exports `FLAG_NAMES`, `FlagName`, `Flags`, `FLAG_ENV`, `ALL_FLAGS_OFF`, and `readFlags`; `core.ts` reads flags if `CoreDeps.flags` is absent.
- `plugins/omp-token-opt/src/graph.ts` exports `GraphifyResult`, `setGraphifyBinForTests`, `graphStamp`, and `runGraphify`; `core.ts` wraps it in `graph_query`, `graph_path`, and `graph_explain` when `host.capabilities.inProcess` is true.
- `plugins/omp-token-opt/src/index.ts` default-exports `tokenOpt(pi)`, which calls `createTokenOpt(createOmpHost(pi), ompCoreDeps())`.
- `plugins/omp-token-opt/src/index-test-helpers.ts` exports test utilities including `mount`, `tempDir`, `useEnv`, `useHome`, `cleanups`, and `drainCleanups`.

## Contracts

- `BoundedSet` throws `RangeError` unless `max` is a safe integer in `[1, 1_000_000]`; `add` and `has` refresh recency and insertion beyond `max` evicts the oldest entry.
- `createSessionBudget` throws `RangeError` unless the limit is a positive safe integer; `parseSessionBudget` returns `null` for unset, empty, zero, negative, fractional, or non-numeric input. `spend` treats non-finite or negative input as `0`, tiers change at 80% and 100% of the limit, and `events()` returns a copy capped at 50 entries. `capFor` returns the base cap for `normal`, half for `tight`, one-fifth for `minimal`, floored at 200.
- `shrinkToolText` and `balanceDirectionalIsolates` catch internal errors and return the original or empty string; `shrinkToolText` returns unchanged text when estimated saving is non-positive, when text is below the threshold, or when `looksLikeEditableSource` matches.
- `headTail` and related helpers in `compress.ts` adjust cuts to avoid lone surrogates, dangling ZWJ, split regional-indicator pairs, and unbalanced directional isolates, and insert an omitted-character marker.
- `elideBlobs` replaces only runs meeting length and distinct-character thresholds and calls its `key` callback at most once; otherwise it returns the input unchanged with `count: 0`.
- `core.ts` distinguishes fail-open paths (for example ledger, sink, and status failures) from fail-closed tool-call paths returning `requiresApproval: true` with `dangerous: true` for multi-field, delegation, non-string, breakout, already-`rtk`, or plugin-source-targeting calls.

## Connections

- `core.ts` imports Node `crypto`, `fs`, `os`, `path`, and `url` APIs and sibling modules `bounded-set.ts`, `budget.ts`, `compress.ts`, `elide.ts`, `normalize.ts`, `estimate.ts`, `flags.ts`, `skim.ts`, `graph.ts`, `host/types.ts`, `pointer.ts`, `refresh.ts`, `remote-sink.ts`, `shared-cache.ts`, and `ledger.ts`.
- `compress.ts` depends only on `estimate.ts`; `elide.ts` depends on `compress.ts` for `DEFAULT_CAP`.
- `graph.ts` uses `Bun.which`, `Bun.spawn`, and `Bun.sleep`, plus `node:fs` and `node:path`.
- `core.ts` spawns `rtk` and graph-related work through `Bun.spawn`, restricts trusted binary directories, and sanitizes the spawn environment.

## Review notes

- Check LRU order, tier boundary arithmetic, event-log truncation, and token-cap flooring in `budget.ts` and `bounded-set.ts`.
- Check grapheme, surrogate, regional-indicator, and isolate handling in `compress.ts` whenever cut logic changes; verify omitted counts and `saved === baseline - current`.
- In `core.ts`, verify shell/delegation/write-like classification, command-field detection, `targetsPluginSource` path resolution, trusted-binary ownership/mode checks, `hasShellBreakout`, and that budget spend and ledger recording happen exactly once per emission.
- In `graph.ts`, verify cache keys include the `graph.json` stamp, keyed-cache bypass when the stamp is `"none"`, L2 timeout behaviour, singleflight lease handling, output capping, and exit-code mapping.
- Confirm new flags default off in `flags.ts` and that `index.ts` host wiring remains limited to constructing the host and calling `createTokenOpt`.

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
