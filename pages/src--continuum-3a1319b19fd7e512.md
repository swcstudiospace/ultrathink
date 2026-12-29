<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"e9b6bdff39e1d5380f604106e886a23531a237b8b45e456863b879f06cfe7051","sourceSha":"5a8980a929343d841dada88acad7c51aab1a127b","sources":["src/continuum/actor-system.ts","src/continuum/cli.ts","src/continuum/graph-run.ts","src/continuum/graph-run.worker.ts","src/continuum/jetstream-sink.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/run-journal.ts","src/continuum/run-log.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the per-PR review continuum, wave handoff to AI surfaces, resumable graph runs, and transition fan-out to external sinks.

## Interface

- `src/continuum/log.ts` exports `createContinuum`, `foldContinuum`, `appendEntry`, `continuumBlock`, `parseContinuum`, `SURFACES`, `isSurfaceId`, `isWaveAssignee`, `assigneeName`, and types `ReviewContinuum`, `ContinuumEntry`, `NodeView`, `WaveAssignee`. `src/continuum/session.ts` and `src/continuum/waves.ts` call these to restore, append, and fold state.
- `src/continuum/waves.ts` exports `recordRound`, `recordFix`, `proposeWave`, `openWave`, `landWave`, `withdrawWave`, `foldWaveComments`, `buildWaveMarker`, `parseWaveMarker`, `waveAccess`, `mayRelease`, `crossRepositoryQuery`, and `forkAnswer`. `src/continuum/session.ts` calls them from `ContinuumSession` methods; `src/continuum/cli.ts` calls `foldWaveComments`, `openWave`, and the marker helpers.
- `src/continuum/session.ts` exports `createContinuumSession`, `continuumEnabled`, and `WAVE_LABEL_PREFIX`, returning `wave`, `review`, `resume`, `stall`, `fix`, `waveOut`, `heldByWave`, `land`, `labels`, and `render`.
- `src/continuum/cli.ts` exports `runWaveCli` and `CliDeps`, dispatching `list`, `show`, `claim`, `ask`, `answer`, `release`, and `cancel`; its module-main block passes `defaultRun`, `process.env`, and `Date.now`.
- `src/continuum/policy.ts` exports `stallSignal`, `waveSurfaces`, `waveLimits`, `nextAssignee`, and `DEFAULT_WAVE_LIMITS`. `src/continuum/render.ts` exports `plain`, `oneLine`, `renderTrace`, `continuumSection`, and `WAVE_RULES`.
- `src/continuum/graph-run.ts` exports `runGraph`, `NodeDefinition`, `NodeContext`, `GraphRunOptions`, and `GraphOutcome`. `src/continuum/run-journal.ts` exports `RunJournal`, `readRun`, `NodeSpec`, and `NodeView`; `src/continuum/run-log.ts` exports `openRunLog`, `readRunLog`, `runLogPath`, `RunBusyError`, and `RunLogError`.
- `src/continuum/actor-system.ts` exports `createContinuumActorSystem`, `stateValueName`, `createMemoryTransitionSink`, `ContinuumTransitionRecord`, `TransitionSink`, and `ContinuumActorSystem`. `src/continuum/jetstream-sink.ts` exports `createJetStreamTransitionSink`, `continuumTransitionSubject`, and `continuumTransitionPayload`. `src/continuum/graph-run.worker.ts` exports `reviewGraph`, `World`, and `RUN_ID` for its test harness.

## Contracts

- In `src/continuum/log.ts`, `appendEntry` normalizes note whitespace, clips notes to 240 code points, assigns `seq` from the last entry, and returns `false` without appending when replay or the phase node refuses the entry. Duplicate `OPEN` for an existing node also returns `false`.
- `parseContinuum` in `src/continuum/log.ts` uses only the last matching marker block, enforces version `1`, validates node ids against `round-`, `fix-`, or `wave-` plus digits, validates entry types, and returns `undefined` on gunzip, JSON, or shape failure. `continuumBlock` sheds notes then oldest nodes until the base64 gzip fits 16000 chars, preserving `tried` and `heldUpTo` when surface waves are dropped.
- `src/continuum/waves.ts` allows one non-landed, non-held wave via `openWave`. Markers match only the first comment line; `foldWaveComments` advances `seen` monotonically, skips ids at or below `read`, stops without advancing `read` when access lookup returns `undefined`, and treats `answer` and `cancel` as maintainer-only. `proposeWave` returns `undefined` when the order is empty, a wave is open, or `ownerOnly()` returns `undefined`.
- `stallSignal` in `src/continuum/policy.ts` returns `undefined` with fewer than two scores, then checks recurrence, pattern, and stalled signals in that order against `survivedReviews`, `patternRepeats`, and `stallRounds`, defaulting to 3 each.
- In `src/continuum/run-log.ts`, entries carry sequential `seq` and chain checksums over the previous checksum and JSON. `append` returns the stored entry for a duplicate id, fsyncs before recording the entry in memory, and throws `RunLogError` after a failed write. A torn final line is moved aside and truncated on open; other checksum or shape faults move the file aside as corrupt when opening for write and throw. `openRunLog` throws `RunBusyError` when the file lock times out.
- `src/continuum/run-journal.ts` refuses events for unopened nodes, duplicate opens, phase transitions the node cannot take, `LAND` without the recorded result evidence, intents after a receipt, and receipts without an intent. Duplicate record ids are no-ops, so first receipt and first result win.
- `runGraph` in `src/continuum/graph-run.ts` throws `RangeError` for `concurrency <​ 1`. It validates duplicate ids and unsatisfiable `needs`, restores landed nodes without rerunning them, resumes only interrupted or explicitly released held nodes, records a node result before landing, and reuses recorded effect receipts. A non-repeatable effect with an earlier intent, no receipt, and no successful `recover` throws `UnsettledEffectError` inside node work.
- In `src/continuum/actor-system.ts`, phase sends emit only when the underlying send returns non-null, and review sends emit only when `result.applied` is true. Each sink call is caught to `undefined`; `flush` waits until the pending set empties. `src/continuum/jetstream-sink.ts` returns without publishing when `ULTRATHINK_CONTINUUM_EVENTS` is `"0"` or no endpoint resolves, and catches publish failures.
- `runWaveCli` in `src/continuum/cli.ts` returns 0 on success, 1 for `WaveError`, and 2 with usage for unknown verbs; non-`WaveError` exceptions propagate.

## Connections

- `src/continuum/log.ts`, `src/continuum/run-journal.ts`, and `src/continuum/actor-system.ts` depend on `createPhaseNode` from `src/continuum/kernel/driver.ts`; `src/continuum/graph-run.ts` depends on `runGraphActors` from `src/continuum/kernel/graph-run.machine.ts`.
- `src/continuum/actor-system.ts` wraps `createReviewContinuum` and `sendReviewEvent` from `src/ship/review-continuum.machine.ts`. `src/continuum/jetstream-sink.ts` reuses `publish` and `resolveEndpoint` from `src/wiki/events.ts`.
- `src/continuum/cli.ts` depends on `src/ship/findings.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/run.ts`, and a `gh` executable through the injected `Run`. `src/continuum/run-log.ts` depends on `holdFileLock` from `src/claude/atomic.ts`, helpers from `src/durable-file.ts`, and `isRecord` and `parseJson` from `src/shared.ts`, plus Node `fs`, `crypto`, `path`, and `zlib` via `src/continuum/log.ts`.

## Review notes

- Check that any new entry type is added consistently to `toPhaseEvent`, `ENTRY_TYPES`, marker or session callers, and trace rendering, since `parseContinuum` drops unrecognized entries by replaying only validated ones.
- Check `seen`, `read`, and `heldUpTo` updates together: `foldWaveComments`, `continuumBlock` shedding, and `heldByWave` in `src/continuum/session.ts` jointly decide whether comments are reread or treated as wave-held.
- Check changes to `mayRelease`, `actor` in `src/continuum/cli.ts`, and `applyMarker` as one path, because CLI pre-checks and driver folding must refuse the same releases.
- Check effect changes in `src/continuum/graph-run.ts` against intent-before-perform and receipt-before-return in `RunJournal`, especially repeatable, recoverable, and interrupted cases.
- Check that new transition emissions keep `contextRefs` to identifying references only and preserve the applied-only emission guards in `src/continuum/actor-system.ts`.

<!-- openwiki:generated -->

## Used by

- `src/claude/resumable-planning.ts`
- `src/ship/muse-ci.ts`
- `src/substrate/dataplane-continuum.ts`
- `src/workflow/phase-loop-log.ts`
- `src/workflow/phase-loop-store.ts`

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
