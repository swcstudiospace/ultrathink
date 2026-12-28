<!-- openwiki:v1 {"module":"plugins/omp-token-opt/bench","sourcesHash":"67780446a456d06cc041d3508f00ecb0527aa155108eb907c9dcd9bf5d932841","sourceSha":"aa65293ccc1069cd371b7158a594ee31d0d3ed46","sources":["plugins/omp-token-opt/bench/blob-ab.ts","plugins/omp-token-opt/bench/bpe.ts","plugins/omp-token-opt/bench/micro.ts","plugins/omp-token-opt/bench/normalize-ab.ts","plugins/omp-token-opt/bench/record-flags-off.ts","plugins/omp-token-opt/bench/record.ts","plugins/omp-token-opt/bench/run.ts"]} -->
# plugins/omp-token-opt/bench

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase measures token savings, latency, and recovery correctness for the token-optimisation transforms by replaying recorded tool-result fixtures through them.

## Interface

- `plugins/omp-token-opt/bench/bpe.ts` exports `bpeCount(text)`, called by `measureTokens` in `plugins/omp-token-opt/bench/run.ts`.
- `plugins/omp-token-opt/bench/record-flags-off.ts` exports `FixtureReplay`, `TOOL_RESULT_DIR`, `GOLDEN_DIR`, `listFixtureFiles()`, `replayFixtures(overrides)`, and `serializeGolden(replay)`; its own entry point under `import.meta.main` records goldens, or replays in-process when passed `--replay-child`.
- `plugins/omp-token-opt/bench/blob-ab.ts`, `plugins/omp-token-opt/bench/normalize-ab.ts`, `plugins/omp-token-opt/bench/micro.ts`, and `plugins/omp-token-opt/bench/record.ts` export nothing; they run at load. `blob-ab.ts` and `normalize-ab.ts` print a JSON report or write it to the `--out` path. `micro.ts` prints a JSON array of timing stats. `record.ts` writes fixtures and prints a count line.
- `plugins/omp-token-opt/bench/run.ts` exports nothing; it runs `run(parseArgs(process.argv.slice(2)))` at load, accepting `--flags none|all|name[,name...]` and `--out <​path>`, and writes the JSON report to stdout and optionally to the `--out` file.

## Contracts

- `bpeCount` returns `0` for empty or non-string input and for any error thrown by `encode`; otherwise it returns the encoded length.
- In `plugins/omp-token-opt/bench/blob-ab.ts`, `pipeline` applies `elideBlobs` only when the flag is on, then `shrinkToolText` at `DEFAULT_CAP`, using the shrunk text only when `saved > 0`. `recoversExactly` returns false if any marker span exceeds 199 line-steps or `DEFAULT_CAP` characters, if a multi-line span's character count does not match, if a one-line span cannot supply its stated character count, or if the rebuilt text differs from the input. A row passes when a blob-bearing fixture cuts tokens by at least 10% with exact recovery, or when a blob-free fixture's on output equals its off output; both also require latency within +5% or 0.05 ms.
- `plugins/omp-token-opt/bench/normalize-ab.ts` passes a row only when the token cut is at least 10% under the same latency rule; every fixture read from `fixtures/tool-results` produces a row, including no-ops.
- `plugins/omp-token-opt/bench/record.ts` throws when `src/index.ts` is under 4,000 characters, the repeat fixture is under 201 characters, the generated bash log is under 12,000 characters, or fewer than 8 questions exist. `writeIfChanged` skips files whose serialised bytes are unchanged, and `main` deletes `.json` files in the tool-results directory that are not in the wanted set.
- `plugins/omp-token-opt/bench/record-flags-off.ts` throws when the fixture directory is missing or empty, when a fixture lacks a string `toolName`, object `input`, array `content`, or text blocks, when the extension does not register a required handler, when the replay child exits non-zero, or when the child has no `HOME`. `serializeGolden` sorts keys recursively with two-space indent and a trailing newline. `writeGoldens` deletes golden `.json` files not in the expected fixture set.
- `plugins/omp-token-opt/bench/run.ts` throws on unknown arguments, missing `--flags`/`--out` values, `none` combined with flag names, unknown flags, missing or empty fixture and question files, malformed fixtures or questions, an invalid `prices.json`, a missing `graphify` binary, a failed `graphify update`, a missing generated `graph.json`, unregistered handlers or tools, graph query errors, and empty latency sample sets.

## Connections

- `plugins/omp-token-opt/bench/blob-ab.ts` depends on `DEFAULT_CAP` and `shrinkToolText` from `../src/compress.ts`, `elideBlobs` from `../src/elide.ts`, and `estimateTokens` from `../src/estimate.ts`.
- `plugins/omp-token-opt/bench/normalize-ab.ts` depends on the same compress and estimate modules plus `normalizeOutput` from `../src/normalize.ts`.
- `plugins/omp-token-opt/bench/micro.ts` depends on `createLedger` and `SavingsPoint` from `../src/ledger.ts` and on `createSkimArchive` and `skimSource` from `../src/skim.ts`.
- `plugins/omp-token-opt/bench/record-flags-off.ts` and `plugins/omp-token-opt/bench/run.ts` depend on the default export of `../src/index.ts` and on `../src/flags.ts`; `run.ts` also depends on `setGraphifyBinForTests` from `../src/graph.ts` and on `bpeCount`.
- `plugins/omp-token-opt/bench/bpe.ts` depends on `gpt-tokenizer/encoding/cl100k_base`. All scripts use `node:fs`, `node:path`, and `node:url`; `record-flags-off.ts` and `run.ts` additionally spawn child processes and use `Bun.spawn`, `Bun.which`, and temporary directories.

## Review notes

- Check that marker format changes stay consistent between the `MARKER` regex in `plugins/omp-token-opt/bench/blob-ab.ts` and what `elideBlobs` emits, since `recoversExactly` parses path, start, end, and character counts positionally.
- Check any change to `DEFAULT_CAP` or the 200-line span against both the `end - start > 199` check and the `span.length > DEFAULT_CAP` check in `recoversExactly`.
- Check ordering assumptions: fixture files are sorted before replay in `blob-ab.ts`, `normalize-ab.ts`, `record-flags-off.ts`, and `run.ts`, and `record-flags-off.ts` reuses one extension instance across fixtures, so handler state carries between them.
- Check environment handling in `record-flags-off.ts` and `run.ts`: flags are set on every `FLAG_ENV` variable before the extension loads, `HOME` and `PATH` are replaced for isolation, and temporary directories are removed in `finally` blocks.
- Check that changes to golden output preserve `stripTime` removal of `at` and `updatedAt`, sorted-key serialisation, and deletion of stale goldens and stale fixtures.

<!-- openwiki:generated -->

## Files

- `plugins/omp-token-opt/bench/blob-ab.ts`
- `plugins/omp-token-opt/bench/bpe.ts`
- `plugins/omp-token-opt/bench/micro.ts`
- `plugins/omp-token-opt/bench/normalize-ab.ts`
- `plugins/omp-token-opt/bench/record-flags-off.ts`
- `plugins/omp-token-opt/bench/record.ts`
- `plugins/omp-token-opt/bench/run.ts`
