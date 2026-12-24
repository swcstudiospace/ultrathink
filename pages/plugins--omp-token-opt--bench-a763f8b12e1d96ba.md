<!-- openwiki:v1 {"module":"plugins/omp-token-opt/bench","sourcesHash":"cd1feb0b41b8179ac6668bb4bc80bbdfd3f7e4f4a75d15f1a054465f6d0750fd","sourceSha":"64c69c7076302d830db21c11dc4a0be65faf178b","sources":["plugins/omp-token-opt/bench/blob-ab.ts","plugins/omp-token-opt/bench/bpe.ts","plugins/omp-token-opt/bench/micro.ts","plugins/omp-token-opt/bench/normalize-ab.ts","plugins/omp-token-opt/bench/record-flags-off.ts","plugins/omp-token-opt/bench/record.ts","plugins/omp-token-opt/bench/run.ts"]} -->
# plugins/omp-token-opt/bench

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module benchmarks and gates the token-optimisation behaviour of the plugin against recorded tool-result fixtures.

## Interface

- `plugins/omp-token-opt/bench/bpe.ts` exports `bpeCount(text)`, called by `measureTokens` in `plugins/omp-token-opt/bench/run.ts` for baseline and current text.
- `plugins/omp-token-opt/bench/record-flags-off.ts` exports `FixtureReplay`, `TOOL_RESULT_DIR`, `GOLDEN_DIR`, `listFixtureFiles()`, `replayFixtures(overrides)`, and `serializeGolden(replay)`. Within the provided sources these are called only by that file's `main`, `replayInProcess`, and `writeGoldens`; no other provided file imports them.
- `plugins/omp-token-opt/bench/blob-ab.ts`, `plugins/omp-token-opt/bench/normalize-ab.ts`, `plugins/omp-token-opt/bench/micro.ts`, `plugins/omp-token-opt/bench/record.ts`, and `plugins/omp-token-opt/bench/run.ts` export nothing. The first two scan `process.argv` for `--out <​path>` and otherwise write JSON to stdout; `run.ts` parses `--flags` and `--out` in either `--key value` or `--key=value` form; `record.ts` runs `main()` unconditionally; `micro.ts` runs its benchmarks at top level and prints a JSON array; `record-flags-off.ts` branches on `import.meta.main` and a `--replay-child` argument.

## Contracts

- In `plugins/omp-token-opt/bench/blob-ab.ts`, `recoversExactly` returns `false` if any marker span has `end - start > 199` or span length above `DEFAULT_CAP`, if a multi-line span's character count does not match, or if a single-line run cannot supply the recorded character count, and otherwise requires the rebuild to equal the input exactly. A row passes when a blob-bearing fixture has token cut `>= 0.1`, acceptable latency, and exact recovery; a blob-free row passes only when flag-on output is byte-identical to flag-off and latency is acceptable. Latency fails only when `onMs > offMs * 1.05` and `onMs - offMs > 0.05`.
- `plugins/omp-token-opt/bench/normalize-ab.ts` applies the same latency rule and requires `cut >= 0.1` for every fixture row it emits.
- `bpeCount` returns `0` for empty or non-string input and for any exception from `encode`.
- `plugins/omp-token-opt/bench/record-flags-off.ts` throws on a missing or empty fixture directory, on malformed fixture fields or non-text blocks, when the extension does not register `tool_call`, `tool_result`, or `message_end`, when the replay child exits non-zero, and when the child has no `HOME`. It strips `at` and `updatedAt` keys recursively from emitted events, serialises goldens with recursively sorted keys and a trailing newline, and deletes `.json` goldens whose fixture is no longer produced.
- `plugins/omp-token-opt/bench/record.ts` throws when the generated bash log, `src/index.ts`, the repeat fixture, or the question list falls below its coded minimum sizes; `writeIfChanged` leaves byte-identical files untouched, and stale `.json` files in the tool-results directory are removed.
- `plugins/omp-token-opt/bench/run.ts` throws on unknown arguments, missing `--flags`/`--out` values, `none` combined with flag names, unknown flag names, missing or empty fixture and question files, malformed fixtures, questions, or prices, a missing `graphify` binary or graph output, graph-query errors matching its failure pattern, and empty latency sample sets.

## Connections

- `blob-ab.ts` depends on `DEFAULT_CAP` and `shrinkToolText` from `../src/compress.ts`, `elideBlobs` from `../src/elide.ts`, and `estimateTokens` from `../src/estimate.ts`; `normalize-ab.ts` uses the same compress and estimate imports plus `normalizeOutput` from `../src/normalize.ts`.
- `micro.ts` depends on `createLedger` from `../src/ledger.ts` and `clearSkimArchive`, `readSkimSpan`, `rememberSkim`, and `skimSource` from `../src/skim.ts`.
- `record-flags-off.ts` and `run.ts` both load the default export from `../src/index.ts` against a mock `pi` object, use `FLAG_ENV` and `FLAG_NAMES` from `../src/flags.ts`, and read `fixtures/tool-results`; `run.ts` additionally reads `fixtures/graph-questions.json` and `prices.json`, calls `readFlags` and `setGraphifyBinForTests` from `../src/graph.ts`, invokes `Bun.which("graphify")` and `Bun.spawn`, and both files use `Bun.spawn` or temp directories under the OS temp dir. `bpe.ts` depends on `gpt-tokenizer/encoding/cl100k_base`.

## Review notes

- Check any change to the elision marker format against the `MARKER` regex and the span arithmetic in `recoversExactly`, including the 199-line and `DEFAULT_CAP` bounds and the single-line offset calculation.
- Check fixture ordering and instance lifetime: `run.ts` and `record-flags-off.ts` replay fixtures in sorted order through one extension instance for token measurement, while `run.ts` latency measurements instantiate a fresh extension per sample.
- Check environment handling in `record-flags-off.ts` and `run.ts`: flag variables are stripped or explicitly set before the extension loads, `HOME` and `PATH` are redirected, and temp directories are removed in `finally` blocks.
- Check golden stability in `serializeGolden` and `writeGoldens`, stale-file deletion scope in both recorder files, and the graph failure pattern and cache reset in `measureGraphQuery` when graph handling changes.

<!-- openwiki:generated -->

## Files

- `plugins/omp-token-opt/bench/blob-ab.ts`
- `plugins/omp-token-opt/bench/bpe.ts`
- `plugins/omp-token-opt/bench/micro.ts`
- `plugins/omp-token-opt/bench/normalize-ab.ts`
- `plugins/omp-token-opt/bench/record-flags-off.ts`
- `plugins/omp-token-opt/bench/record.ts`
- `plugins/omp-token-opt/bench/run.ts`
