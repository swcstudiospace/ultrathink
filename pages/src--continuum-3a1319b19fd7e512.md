<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"773784c6cf2b37edd584d3e4fc6854b9e59fd25b4364af113ae58da6db0a24a8","sourceSha":"02a586078d4cccb04055565ebcdb3df2c7740f80","sources":["src/continuum/actor-system.ts","src/continuum/cli.ts","src/continuum/graph-run.ts","src/continuum/graph-run.worker.ts","src/continuum/jetstream-sink.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/run-journal.ts","src/continuum/run-log.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements per-PR review continuums, resumable graph runs, and transition emission for continuum machines.

## Interface

`src/continuum/actor-system.ts` exports `createContinuumActorSystem`, `ContinuumTransitionRecord`, `TransitionSink`, `stateValueName`, and `createMemoryTransitionSink`; its `spawnPhaseNode`/`spawnReviewContinuum` wrappers call `createPhaseNode` and `createReviewContinuum`/`sendReviewEvent`. `src/continuum/jetstream-sink.ts` exports `createJetStreamTransitionSink`, `continuumTransitionSubject`, and `continuumTransitionPayload`. `src/continuum/graph-run.ts` exports `runGraph`, `NodeDefinition`, `NodeContext`, `GraphRunOptions`, and `GraphOutcome`, delegating scheduling to `runGraphActors`.

`src/continuum/log.ts` exports `createContinuum`, `foldContinuum`, `appendEntry`, `parseContinuum`, `continuumBlock`, `CONTINUUM_MARKER`, `SURFACES`, and assignee guards. `src/continuum/waves.ts` exports `openWave`, `recordRound`, `recordFix`, `proposeWave`, `withdrawWave`, `landWave`, `foldWaveComments`, `mayRelease`, marker builders/parsers, and fork-query helpers; `src/continuum/session.ts` composes them in `createContinuumSession`. `src/continuum/policy.ts` exports `stallSignal`, `waveSurfaces`, `waveLimits`, and `nextAssignee`; `src/continuum/render.ts` exports `plain`, `oneLine`, `renderTrace`, `continuumSection`, and `WAVE_RULES`.

`src/continuum/run-log.ts` exports `openRunLog`, `readRunLog`, `runLogPath`, `RunLog`, `RunLogError`, and `RunBusyError`; `src/continuum/run-journal.ts` exports `RunJournal`, `readRun`, `NodeSpec`, and its own `NodeView`. `src/continuum/cli.ts` exports `runWaveCli` and `CliDeps`, invoked from its `import.meta.main` block. `src/continuum/graph-run.worker.ts` is a test worker exporting `reviewGraph`, `World`, and `RUN_ID`.

## Contracts

A transition record is emitted only when `node.send` returns non-null or `sendReviewEvent` reports `applied`. Sink calls are caught per sink; `flush()` waits for pending emissions to settle. JetStream emission returns early when `ULTRATHINK_CONTINUUM_EVENTS=0` or no endpoint resolves, and publish errors are caught.

`appendEntry` normalizes note whitespace, clips notes to 240 code points, and returns `false` without appending when replay refuses the entry. `parseContinuum` uses only the last continuum block, enforces version `1`, node and entry-type patterns, and returns `undefined` on unusable input. `continuumBlock` sheds notes then oldest nodes to fit its encoded-size limit.

In `src/continuum/run-log.ts`, entries are sequential, id-deduplicated, checksum-chained to the previous line and run id, and appended with `fsync`; a torn final line is set aside, other corruption is set aside and refused, and a newer version is refused. `src/continuum/run-journal.ts` refuses events before writing, requires `LAND` evidence to match the recorded result, and throws when a node is redeclared differently. `runGraph` rejects concurrency below `1`, rejects duplicate or unsatisfiable node definitions, returns only `landed` or `held`, reuses recorded effect receipts, and holds nodes whose run or unsettled effect fails.

Wave markers count only as a comment's first line. `foldWaveComments` processes markers in comment-id order, advances `read` only through decided markers, and stops at the first marker whose access lookup is undefined. The CLI maps `WaveError` to exit `1`, unknown verbs to exit `2`, and rethrows other errors.

## Connections

The module depends on `src/continuum/kernel/driver.ts`, `src/continuum/kernel/phase-state.machine.ts`, and `src/continuum/kernel/graph-run.machine.ts` for phase and graph execution, on `src/ship/review-continuum.machine.ts` for review actors, and on `src/wiki/events.ts` for JetStream endpoint resolution and publishing. `src/continuum/cli.ts` also uses `src/ship/findings.ts`, `src/ship/muse-verdict-comment.ts`, and `src/ship/run.ts`. `src/continuum/run-log.ts` uses Node filesystem/crypto APIs plus lock and durable-file helpers from `src/claude/atomic.ts` and `src/durable-file.ts`; `src/continuum/log.ts` uses Node `zlib`.

## Review notes

Check that refused phase or review events still emit no record, that `stateValueName` never records `[object Object]`, and that new machines using `emit` only emit after an applied transition. Check `continuumBlock` shedding preserves transition entries, the newest wave, `tried`, and `heldUpTo`, and that replay caching in `src/continuum/log.ts` is not bypassed by same-length mutation.

Check checksum, `runLogPath`, entry-id construction, and log version changes against existing run logs, because they affect dedup and reopening. Check effect changes preserve intent-before-perform and receipt-before-return ordering, and that `repeatable`/`recover` paths still handle attempts without receipts. Check wave changes keep one open wave, maintainer-only `answer`/`cancel`, release authorization, comment-window tracking, and CLI label updates after a marker is already posted.

<!-- openwiki:generated -->

## Used by

- `src/ship/muse-ci.ts`
- `src/substrate/dataplane-continuum.ts`

## Files

- `src/continuum/actor-system.ts`
- `src/continuum/cli.ts`
- `src/continuum/graph-run.ts`
- `src/continuum/graph-run.worker.ts`
- `src/continuum/jetstream-sink.ts`
- `src/continuum/log.ts`
- `src/continuum/policy.ts`
- `src/continuum/render.ts`
- `src/continuum/run-journal.ts`
- `src/continuum/run-log.ts`
- `src/continuum/session.ts`
- `src/continuum/waves.ts`
