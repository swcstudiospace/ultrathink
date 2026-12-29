<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"3ba44d2c8f5972d4ce27ae1101c3676e87237cf9ce37332f593a489fa467ac68","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/continuum/actor-system.ts","src/continuum/cli.ts","src/continuum/jetstream-sink.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the per-PR review continuum: an append-only node log folded through the phase machine, wave handoff to AI surfaces or the owner, stall policy, rendering, CLI operations, and transition-record emission to sinks.

## Interface

`src/continuum/log.ts` exports `SURFACES`, `SURFACES`-derived types, `isSurfaceId`, `isWaveAssignee`, `assigneeName`, `ContinuumEntry`, `ReviewContinuum`, `NewEntry`, `NodeView`, `createContinuum`, `foldContinuum`, `appendEntry`, `CONTINUUM_MARKER`, `continuumBlock`, and `parseContinuum`. `src/continuum/waves.ts` exports `openWave`, `recordRound`, `recordFix`, `proposeWave`, `withdrawWave`, `landWave`, `buildWaveMarker`, `parseWaveMarker`, `waveAccess`, `mayRelease`, `foldWaveComments`, `crossRepositoryQuery`, and `forkAnswer`, plus wave, marker, comment, and access types. `src/continuum/policy.ts` exports `stallSignal`, `waveSurfaces`, `waveLimits`, `nextAssignee`, `DEFAULT_WAVE_LIMITS`, and evidence/score/limit types. `src/continuum/session.ts` exports `WAVE_LABEL_PREFIX`, `continuumEnabled`, `createContinuumSession`, and session input/result types; it is called by the driver-side code in the shown sources only through its own construction path. `src/continuum/render.ts` exports `plain`, `oneLine`, `renderTrace`, `WAVE_RULES`, and `continuumSection`. `src/continuum/cli.ts` exports `CliDeps` and `runWaveCli(argv, deps)`, invoked from its `import.meta.main` block with `defaultRun`, `process.env`, `Date.now`, and `console.log`. `src/continuum/actor-system.ts` exports `ContinuumTransitionRecord`, `TransitionSink`, `ContinuumActorSystem`, `stateValueName`, `createContinuumActorSystem`, and `createMemoryTransitionSink`. `src/continuum/jetstream-sink.ts` exports `JetStreamPublish`, `continuumTransitionSubject`, `continuumTransitionPayload`, `JetStreamTransitionSinkOptions`, and `createJetStreamTransitionSink`.

## Contracts

In `src/continuum/log.ts`, `appendEntry` normalizes whitespace, clips notes to 240 code points, assigns `seq` as previous `seq + 1`, and appends only if `apply` succeeds; duplicate `OPEN` or a kernel-refused transition returns `false` and leaves `entries` unchanged. `foldContinuum` derives `NodeView[]` by replay, cached in a `WeakMap` keyed by continuum object with rebuild when cached count differs from `entries.length`. `continuumBlock` tries full notes, then reason-note limits `MAX_SAFE_INTEGER`, `48`, `1`, then repeatedly drops oldest nodes until gzip/base64 fits `BLOCK_LIMIT` 16000 or no progress; `encode` returns `undefined` when JSON exceeds `INFLATE_LIMIT` 1000000 or encoding exceeds the block limit. `parseContinuum` takes the last marker block, gunzips with `maxOutputLength: INFLATE_LIMIT`, requires `version: 1`, string `repo`, numeric `pr`, and array `entries`, re-validates each entry (node pattern `^(?:round|fix|wave)-\d{1,15}$`, known entry types, string `at`/`actor`, optional fields type-checked, `cancelled` only for `HOLD`), replays via `appendEntry`, and returns `undefined` on any exception or shape failure.

In `src/continuum/waves.ts`, `openWave` returns the last wave node whose state is neither `landed` nor `held`. `proposeWave` returns `undefined` when `order` is empty, a wave is open, or `ownerOnly()` returns `undefined`; forked or owner-assigned waves get `ACTIVATE` then `GATE`. `triedAssignees` excludes held waves whose last entry has `cancelled`. `parseWaveMarker` accepts only a first line matching ``, truncates text to 240 chars after whitespace collapsing. `foldWaveComments` sorts by comment id, updates `seen`, skips ids `<​= read`, stops the whole fold when `applyMarker` returns `false`, and otherwise sets `read` to that comment id. `applyMarker` returns `false` only when access lookup yields `undefined`; `none` access, non-maintainer `answer`/`cancel`, mismatched wave, or failed `mayRelease` consume the marker without appending. `release` additionally returns `false` when a next assignee must be known but `ownerOnly()` is `undefined`.

In `src/continuum/policy.ts`, `stallSignal` returns `undefined` for fewer than two scores, else first-match precedence `recurrence`, then `pattern`, then `stalled` using `DEFAULT_WAVE_LIMITS` `{survivedReviews: 3, patternRepeats: 3, stallRounds: 3}`. `waveSurfaces` returns `[]` for `off`, deduplicated recognized ids, or the default `["muse", "duet"]` for unset/unrecognized values. `waveLimits` overrides `stallRounds` only for integer env values `>= 2`. `nextAssignee` returns the first untried surface or `"owner"`.

In `src/continuum/session.ts`, `createContinuumSession` restores only when repo/pr match, else creates a fresh continuum; an unreadable marker sets `heldUpTo` from `seen`, empty surface order withdraws any open wave, `stall()` returns `undefined` when no latest review, latest passed, waves off, or an attempt is owed after cancel, and `heldByWave` returns `true` for unreadable logs or ids `<​= heldUpTo`, else checks surface-wave entry windows. `render()` returns `` with no block when unreadable and comments were not supplied.

In `src/continuum/actor-system.ts`, emission occurs only when `node.send` returns non-null or `sendReviewEvent` reports `applied`; `emit` wraps each sink call in a promise whose rejection is caught to `undefined`, tracks it in `pending`, and `flush()` loops until `pending` empties. `stateValueName` returns strings directly, folds object leaf paths dot-joined within branches and `+`-joined across them, else `String(value)`. In `src/continuum/jetstream-sink.ts`, `recordTransition` returns immediately when `ULTRATHINK_CONTINUUM_EVENTS === "0"` or endpoint resolves to `null`, caches a resolved endpoint for 60000 ms, and catches publish rejection to `null`; subjects replace `[^A-Za-z0-9_-]+` with `-`, trim leading/trailing `-`, and default empty to `unknown`.

In `src/continuum/cli.ts`, `target` throws `WaveError` with usage unless repo matches `owner/repo` and pr is a positive integer; `runWaveCli` returns `0` on success, `1` for `WaveError`, `2` with usage for unknown verbs, and rethrows non-`WaveError` errors. `gh` throws `WaveError` on non-zero exit. `claim` requires proposed state and matching assignee; `ask` requires `active`, `answer` requires `gated`, `release` rejects `owner` and enforces `mayRelease`, `cancel` requires maintainer access. Label moves after a posted `release`/`cancel` marker are caught and reported without changing the exit path.

## Connections

`src/continuum/log.ts`, `src/continuum/session.ts`, and `src/continuum/actor-system.ts` depend on `createPhaseNode`, `PhaseNode`, `PhaseState`, and `PhaseEvent` from `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts`. `src/continuum/actor-system.ts` also imports `createReviewContinuum`, `sendReviewEvent`, and review-continuum types/version from `src/ship/review-continuum.machine.ts`. `src/continuum/jetstream-sink.ts` imports `publish`, `resolveEndpoint`, and `Endpoint` from `src/wiki/events.ts`. `src/continuum/cli.ts` imports `isOpenForScoring` and `parseLedgerFromComment` from `src/ship/findings.ts`, `readVerdictCommentBody` from `src/ship/muse-verdict-comment.ts`, and `defaultRun`, `Run` from `src/ship/run.ts` and `src/ship/types.ts`. Internally, `src/continuum/session.ts` calls `src/continuum/log.ts`, `src/continuum/policy.ts`, `src/continuum/render.ts`, and `src/continuum/waves.ts`; `src/continuum/cli.ts` calls `src/continuum/log.ts`, `src/continuum/policy.ts`, `src/continuum/render.ts`, `src/continuum/session.ts` for `WAVE_LABEL_PREFIX`, and `src/continuum/waves.ts`. `src/continuum/log.ts` uses `node:zlib` gzip/gunzip.

## Review notes

Check replay-cache invalidation in `src/continuum/log.ts` whenever `entries` is mutated outside `appendEntry`, and that shedding in `continuumBlock`/`dropOldestNodes` preserves `tried`, `heldUpTo`, node numbering via highest suffix, and the newest wave. Check marker ordering and the `read`/`seen` advance in `foldWaveComments`, especially access-`undefined` halting and consumed-but-refused markers, plus `mayRelease` claim-actor logic after replay changes. Check `parseContinuum` filtering does not silently accept reordered or partially invalid logs beyond skipping invalid entries. Check session unreadable-log and waves-off paths keep `heldByWave` and `render()` consistent. Check CLI paths post markers before label changes and do not double-apply on retry. Check actor-system emission sites still gate on applied transitions only, keep `contextRefs` to the fields constructed there, and that new sinks cannot throw into callers; check JetStream endpoint caching, subject sanitization, and the `ULTRATHINK_CONTINUUM_EVENTS=0` early return.

<!-- openwiki:generated -->

## Used by

- `src/ship/muse-ci.ts`
- `src/substrate/dataplane-continuum.ts`

## Files

- `src/continuum/actor-system.ts`
- `src/continuum/cli.ts`
- `src/continuum/jetstream-sink.ts`
- `src/continuum/log.ts`
- `src/continuum/policy.ts`
- `src/continuum/render.ts`
- `src/continuum/session.ts`
- `src/continuum/waves.ts`
