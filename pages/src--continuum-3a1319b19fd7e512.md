<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"a58b11812c32960877cc01f8d908f22beb2108014288b2a5e5cefa259167a2cb","sourceSha":"95dad6d8ad49c77d64761bc780ffd250491ae115","sources":["src/continuum/actor-system.ts","src/continuum/cli.ts","src/continuum/graph-run.ts","src/continuum/graph-run.worker.ts","src/continuum/jetstream-sink.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/run-journal.ts","src/continuum/run-log.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the per-PR review continuum, wave handoff to AI surfaces or the owner, resumable graph runs, and emission of continuum transition records.

## Interface

- `src/continuum/log.ts` exports `SURFACES`, `createContinuum`, `foldContinuum`, `appendEntry`, `continuumBlock`, `parseContinuum`, `CONTINUUM_MARKER`, and types `ReviewContinuum`, `ContinuumEntry`, `NodeView`, `WaveAssignee`; called by `src/continuum/session.ts`, `src/continuum/waves.ts`, `src/continuum/render.ts`, and `src/continuum/cli.ts`.
- `src/continuum/session.ts` exports `createContinuumSession`, `continuumEnabled`, and `WAVE_LABEL_PREFIX`; its returned session exposes `wave`, `review`, `resume`, `stall`, `fix`, `waveOut`, `heldByWave`, `land`, `labels`, and `render`.
- `src/continuum/waves.ts` exports `openWave`, `recordRound`, `recordFix`, `proposeWave`, `withdrawWave`, `landWave`, `buildWaveMarker`, `parseWaveMarker`, `waveAccess`, `mayRelease`, `foldWaveComments`, `crossRepositoryQuery`, and `forkAnswer`.
- `src/continuum/policy.ts` exports `stallSignal`, `waveSurfaces`, `waveLimits`, `nextAssignee`, and `DEFAULT_WAVE_LIMITS`.
- `src/continuum/render.ts` exports `plain`, `oneLine`, `renderTrace`, `WAVE_RULES`, and `continuumSection`.
- `src/continuum/cli.ts` exports `runWaveCli` and `CliDeps`, handling `list`, `show`, `claim`, `ask`, `answer`, `release`, and `cancel`; its `import.meta.main` block wires `defaultRun`, `process.env`, and `Date.now`.
- `src/continuum/actor-system.ts` exports `createContinuumActorSystem`, `createMemoryTransitionSink`, `stateValueName`, `ContinuumTransitionRecord`, and `TransitionSink`; the system exposes `spawnPhaseNode`, `spawnReviewContinuum`, `emit`, and `flush`.
- `src/continuum/jetstream-sink.ts` exports `createJetStreamTransitionSink`, `continuumTransitionSubject`, and `continuumTransitionPayload`.
- `src/continuum/graph-run.ts` exports `runGraph`, `NodeDefinition`, `NodeContext`, `GraphRunOptions`, and `GraphOutcome`; `src/continuum/run-journal.ts` exports `RunJournal` and `readRun`; `src/continuum/run-log.ts` exports `openRunLog`, `readRunLog`, `runLogPath`, `RunBusyError`, and `RunLogError`.
- `src/continuum/graph-run.worker.ts` exports `RUN_ID`, `World`, and `reviewGraph` for its own `import.meta.main` entry.

## Contracts

- In `src/continuum/log.ts`, `appendEntry` assigns increasing `seq`, normalises whitespace in `note`, clips it to 240 code points, and returns `false` without appending when replay through the phase node refuses; duplicate `OPEN` for a node also returns `false`.
- `parseContinuum` uses only the last matching block, gunzips with a 1,000,000-byte output limit, requires `version: 1`, string `repo`, numeric `pr`, and an entries array, re-validates each entry against node and type patterns, and returns `undefined` on any exception.
- `continuumBlock` tries full encoding, then note-shedding at decreasing reason limits, then dropping oldest non-wave nodes and finally oldest waves while keeping the newest wave; `encode` returns `undefined` above the inflate or 16,000-character block limits.
- `src/continuum/waves.ts` allows at most one open wave via `openWave`; `proposeWave` returns `undefined` when the surface order is empty, a wave is open, or `ownerOnly()` returns `undefined`, and gates an owner wave immediately. `foldWaveComments` processes markers in comment-id order, advances `seen` and `read`, and stops at the first marker whose author access is `undefined`.
- `src/continuum/policy.ts` returns no stall signal with fewer than two scores; recurrence requires age at least `survivedReviews`, pattern requires distinct rounds at least `patternRepeats`, and stalled requires `stallRounds` consecutive non-improving rounds.
- `src/continuum/run-log.ts` chains each line checksum over the previous checksum and run id, fsyncs appends, returns the stored entry for a duplicate id, moves a torn final line aside, sets aside other corrupt content, refuses a log when an earlier corrupt copy exists and no live file does, and throws `RunBusyError` on lock timeout.
- `src/continuum/run-journal.ts` refuses events for unopened nodes, duplicate opens with a different declaration, phase steps the kernel rejects, `LAND` without the recorded result evidence, receipts without intent, and intents after a receipt; `fold` throws `RunLogError` if a stored entry does not fold.
- `src/continuum/graph-run.ts` throws `RangeError` for `concurrency <​ 1`, rejects duplicate or unsatisfiable node definitions, returns a recorded effect receipt without re-performing, and throws its unsettled-effect error when a prior intent has no receipt and is neither repeatable nor recoverable. Nodes left `active` on restore are recorded held with reason `interrupted`.
- `src/continuum/actor-system.ts` emits only when a phase send returns non-null or a review send reports `applied`; each sink call is caught to `undefined`, and `flush` waits until the pending set empties.
- `src/continuum/jetstream-sink.ts` returns without publishing when `ULTRATHINK_CONTINUUM_EVENTS` is `0` or no endpoint resolves, caches a resolved endpoint for 60,000 ms, and catches publish failures.
- `src/continuum/cli.ts` returns `0` on success, `1` for `WaveError`, and `2` for an unknown verb; non-`WaveError` exceptions propagate.

## Connections

- `src/continuum/log.ts`, `src/continuum/session.ts`, `src/continuum/run-journal.ts`, and `src/continuum/actor-system.ts` depend on `src/continuum/kernel/driver.ts`; `src/continuum/run-journal.ts` and `src/continuum/log.ts` also use `src/continuum/kernel/phase-state.machine.ts` types.
- `src/continuum/actor-system.ts` depends on `src/ship/review-continuum.machine.ts`; `src/continuum/jetstream-sink.ts` depends on `src/wiki/events.ts`; `src/continuum/graph-run.ts` depends on `src/continuum/kernel/graph-run.machine.ts`, `src/continuum/run-journal.ts`, and `src/continuum/run-log.ts`.
- `src/continuum/run-log.ts` depends on `src/claude/atomic.ts`, `src/durable-file.ts`, and `src/shared.ts`, plus Node `node:crypto` and `node:fs`; `src/continuum/log.ts` uses `node:zlib`.
- `src/continuum/cli.ts` depends on `src/ship/findings.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/run.ts`, and `src/ship/types.ts`, and invokes `gh` through the injected `Run`.

## Review notes

- Check any change to entry types, node-id patterns, or phase-event mapping in `src/continuum/log.ts` against `parseEntry`, `toPhaseEvent`, and replay caching keyed by entry count.
- Check wave changes for the single-open-wave rule, `read`/`seen` advancement, maintainer-only `answer` and `cancel`, and label updates after a marker is already posted in `src/continuum/cli.ts`.
- Check run-log changes for checksum chaining, seq continuity, duplicate-id handling, torn versus corrupt handling, and the sole-writer inode and size assertion.
- Check effect changes in `src/continuum/graph-run.ts` for intent-before-perform and receipt-before-return ordering, and for the unsettled-effect path.
- Check sink changes for the no-emission-on-refusal rule and for failures remaining invisible to the transition caller while still tracked by `flush`.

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
