<!-- openwiki:v1 {"module":"plugins/omp-token-opt/bench","sourcesHash":"d84b89126a070ccd91d0b67a4f93c2e2304e85bbd2f816fb07e4330d613b5b4c","sourceSha":"986c0f023b0a94150a9c50262d8c35cd9bca27e2","sources":["plugins/omp-token-opt/bench/blob-ab.ts","plugins/omp-token-opt/bench/bpe.ts","plugins/omp-token-opt/bench/micro.ts","plugins/omp-token-opt/bench/normalize-ab.ts","plugins/omp-token-opt/bench/record-flags-off.ts","plugins/omp-token-opt/bench/record.ts","plugins/omp-token-opt/bench/run.ts"]} -->
# plugins/omp-token-opt/bench

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module benchmarks the plugin's token-saving behaviour, records its fixtures and goldens, and gates individual optimisations against those fixtures.

Interface

- Scripts run from the command line: `plugins/omp-token-opt/bench/run.ts` (`--flags none|all|name[,name...]`, `--out <​path>`), `plugins/omp-token-opt/bench/blob-ab.ts` and `plugins/omp-token-opt/bench/normalize-ab.ts` (`--out <​path>`), `plugins/omp-token-opt/bench/record.ts`, `plugins/omp-token-opt/bench/record-flags-off.ts`, and `plugins/omp-token-opt/bench/micro.ts`; all print JSON or a summary to stdout and optionally write `--out`.
- `plugins/omp-token-opt/bench/bpe.ts` exports `bpeCount(text)`, called by `measureTokens` in `plugins/omp-token-opt/bench/run.ts` for the `tokensBpe` totals.
- `plugins/omp-token-opt/bench/record-flags-off.ts` exports `FixtureReplay`, `TOOL_RESULT_DIR`, `GOLDEN_DIR`, `listFixtureFiles()`, `replayFixtures(overrides)`, and `serializeGolden(replay)`; its own `main` records goldens, and `replayFixtures` spawns itself as a child with `--replay-child`.
- The extension under test is driven through a mock `pi` (`on`, `registerTool`, `registerCommand`, `events.emit`, stub `zod`) in `plugins/omp-token-opt/bench/run.ts` and `plugins/omp-token-opt/bench/record-flags-off.ts`, invoking `tool_call`, then `tool_result`, then `message_end` per fixture on one instance.

Contracts

- `bpeCount` returns `0` for empty or non-string input and on any encoder exception.
- Gates: in `plugins/omp-token-opt/bench/blob-ab.ts`, a blob-carrying fixture passes only with `cut >= 0.1`, latency within `+5%` or `0.05 ms`, and exact recovery; a blob-free fixture passes only when flag-on output is byte-identical to flag-off. In `plugins/omp-token-opt/bench/normalize-ab.ts` every row passes only with `cut >= 0.1` and the same latency bound. Recovery in `blob-ab.ts` also requires each marker span to satisfy `end - start <​= 199` and `span.length <​= DEFAULT_CAP`, and the rebuilt text to equal the input byte for byte.
- Loading is strict: missing or empty fixture directories, malformed fixtures or content blocks, a missing `graphify` binary, a failed `graphify update`, a missing `graph.json`, bad `prices.json`, unknown flags or arguments, and a non-zero replay child all throw. `measureGraphQuery` throws when a result is an error or matches `GRAPH_FAILURE`.
- Determinism mechanisms in code: fixtures are read in sorted order, token counts use `estimateTokens`/`bpeCount`, goldens are serialised with recursively sorted keys, `at`/`updatedAt` fields are stripped from emitted events, and writers skip rewriting unchanged files. Latency uses medians: 200 interleaved off/on runs after 30 warm-ups in `blob-ab.ts`, 200 runs per arm in `normalize-ab.ts`, 15 runs in `micro.ts`, and 200 samples after 20 warm-ups plus 5 graph rounds in `run.ts`.
- `record.ts` enforces minimum sizes (bash log, source, repeated fixture, question count) and throws below them; `run.ts` always sets every flag env var to `"1"`/`"0"` before dynamically importing the extension.

Connections

- Source under test: `../src/compress.ts` (`shrinkToolText`, `DEFAULT_CAP`), `../src/elide.ts`, `../src/normalize.ts`, `../src/estimate.ts`, `../src/ledger.ts` and `../src/skim.ts` (in `micro.ts`), plus `../src/index.ts`, `../src/flags.ts`, and `../src/graph.ts` (`setGraphifyBinForTests`) in `run.ts`/`record-flags-off.ts`.
- External: `gpt-tokenizer/encoding/cl100k_base`, Node `node:fs`/`node:os`/`node:path`/`node:url`, `Bun.spawn`/`Bun.which`/`Bun.sleep`, the `graphify` binary, and on-disk inputs `fixtures/tool-results`, `fixtures/graph-questions.json`, `fixtures/flags-off`, and `prices.json`.
- Isolation: `run.ts` and `record-flags-off.ts` use temporary `HOME` directories; the latter also gives the replay child an empty `PATH` directory and strips `TOKEN_OPT_*` and flag env vars before applying overrides.

Review notes

- Check that any change to flag env names, hook registration names, or fixture JSON shape is mirrored across `run.ts`, `record-flags-off.ts`, and `record.ts`, since each re-implements fixture parsing and the mock `pi`.
- Check that golden-affecting changes regenerate `fixtures/flags-off` via `record-flags-off.ts`, and that stale-file deletion in `writeGoldens`/`record.ts` cannot remove files outside the expected set.
- Check that a gate edit does not weaken the blob-free byte-identity check, the single-span recovery limits, or the latency bound shared by both A/B scripts.
- Check that new latency measurements keep warm-up and fresh-instance behaviour, and that temp directories and async ledgers are still cleaned up or flushed in `finally` blocks.

<!-- openwiki:generated -->

## Files

- `plugins/omp-token-opt/bench/blob-ab.ts`
- `plugins/omp-token-opt/bench/bpe.ts`
- `plugins/omp-token-opt/bench/micro.ts`
- `plugins/omp-token-opt/bench/normalize-ab.ts`
- `plugins/omp-token-opt/bench/record-flags-off.ts`
- `plugins/omp-token-opt/bench/record.ts`
- `plugins/omp-token-opt/bench/run.ts`
