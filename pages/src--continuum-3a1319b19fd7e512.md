<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"6b03256074b6754a6ea86608adac425fd4c51883cde40331f66da91bd175dcff","sourceSha":"dbcd2c93e10296b87bfa57845b8f5535084b3e5d","sources":["src/continuum/actor-system.ts","src/continuum/cli.ts","src/continuum/jetstream-sink.ts","src/continuum/kernel/driver.ts","src/continuum/kernel/phase-state.machine.ts","src/continuum/kernel/planning-driver.ts","src/continuum/kernel/planning-session.machine.ts","src/continuum/kernel/planning-shadow.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements per-PR review continua, the phase and planning-session state machines that nodes run on, a CLI for working waves, and sinks that publish applied transitions.

## Interface

- `src/continuum/actor-system.ts` exports `ContinuumTransitionRecord`, `TransitionSink`, `ContinuumActorSystem`, `stateValueName`, `createContinuumActorSystem`, and `createMemoryTransitionSink`; its `spawnPhaseNode` wraps `src/continuum/kernel/driver.ts`, and `spawnReviewContinuum` wraps `createReviewContinuum`/`sendReviewEvent` imported from outside the module.
- `src/continuum/kernel/driver.ts` exports `PhaseState`, `PhaseNode`, and `createPhaseNode`; `src/continuum/kernel/phase-state.machine.ts` exports `PHASE_MACHINE_VERSION`, `PhaseTransitionRecord`, `PhaseContext`, `PhaseEvent`, and `phaseStateMachine`.
- `src/continuum/kernel/planning-driver.ts` exports `PersistedPlanningSession`, `PlanningSession`, and `createPlanningSession`; `src/continuum/kernel/planning-session.machine.ts` exports `PLANNING_MACHINE_VERSION`, `PLANNING_LIMITS`, `PlanningState`, `GATE_PROJECTION`, `CLAIM_STATES`, `BAR_STATES`, `isRunnableGraph`, `planningNodeMachine`, and `planningSessionMachine`; `src/continuum/kernel/planning-shadow.ts` exports `ActorSnapshot`, `PlanningShadow`, and `planningShadow`.
- `src/continuum/log.ts` exports `SURFACES`, `WaveAssignee`, `isSurfaceId`, `isWaveAssignee`, `assigneeName`, `createContinuum`, `foldContinuum`, `appendEntry`, `CONTINUUM_MARKER`, `continuumBlock`, and `parseContinuum`; `src/continuum/waves.ts` exports `openWave`, `recordRound`, `recordFix`, `proposeWave`, `withdrawWave`, `landWave`, `buildWaveMarker`, `parseWaveMarker`, `waveAccess`, `mayRelease`, `foldWaveComments`, `crossRepositoryQuery`, and `forkAnswer`.
- `src/continuum/policy.ts` exports `stallSignal`, `waveSurfaces`, `waveLimits`, `nextAssignee`, and `DEFAULT_WAVE_LIMITS`; `src/continuum/render.ts` exports `plain`, `oneLine`, `renderTrace`, `WAVE_RULES`, and `continuumSection`; `src/continuum/session.ts` exports `WAVE_LABEL_PREFIX`, `continuumEnabled`, and `createContinuumSession`, called by the driver-facing code in `src/continuum/cli.ts`, which exports `CliDeps` and `runWaveCli` and runs it when `import.meta.main`.
- `src/continuum/jetstream-sink.ts` exports `continuumTransitionSubject`, `continuumTransitionPayload`, and `createJetStreamTransitionSink` for use as a `TransitionSink`.

## Contracts

- In `src/continuum/kernel/phase-state.machine.ts`, `proposed` only takes `ACTIVATE`, `active` takes `GATE`/`HOLD`/`BLOCK` and `LAND` guarded by non-empty `evidenceRef`, `gated` takes `GATE_APPROVE`/`GATE_REJECT`/`HOLD`/`BLOCK`, `held` takes `RESUME` (to `gated` when `holdOrigin === "gated"`, else `active`) and `REPROPOSE`, and `landed` is `final`; each applied transition appends a `PhaseTransitionRecord` to `history`. `createPhaseNode` returns `null` from `send` when `actor.getSnapshot().can(event)` is false, with no send performed.
- In `src/continuum/actor-system.ts`, emission happens only when the phase `send` returns non-null or the review `send` reports `applied`; `emit` catches each sink's rejection, tracks the promise in `pending`, and `flush` waits until `pending` empties.
- In `src/continuum/log.ts`, `appendEntry` assigns `seq` as last-plus-one, flattens and clips `note` at 240 code points, and pushes only when replay through `createPhaseNode` accepts it; duplicate `OPEN` and refused events return `false` without pushing. `parseContinuum` takes the last matching block, gunzips with a 1,000,000-byte cap, requires `version === 1`, validates entries against `ENTRY_TYPES` and `NODE_PATTERN`, replays them through `appendEntry`, and returns `undefined` on any exception or shape mismatch.
- In `src/continuum/kernel/planning-driver.ts`, `send` returns `duplicate` for ids in `applied` or `kept`, `refused` when `REPLAN` would exceed `KEPT_LIMIT`, when the session actor cannot take the event, or when a node actor cannot; `restoreStored` throws `Error("planning snapshot is malformed")` for shape, graph, settled/degraded/stopped/orphaned, or evidence violations and a version-mismatch error when `stored.version !== PLANNING_MACHINE_VERSION`. `createPlanningSession` throws `RangeError` for negative `inactivityMs` and clamps it to 2,147,483,647.
- In `src/continuum/waves.ts`, `proposeWave` returns `undefined` when `order` is empty, a wave is already open, or `ownerOnly()` returns `undefined`; `parseWaveMarker` matches only the first line against `MARKER_PATTERN`; `foldWaveComments` processes comments in ascending `id`, skips ids at or below `read`, and stops without advancing `read` when `applyMarker` returns `false`.
- In `src/continuum/cli.ts`, `runWaveCli` returns 2 with usage for unknown verbs, 1 for `WaveError`, and 0 otherwise, rethrowing non-`WaveError` errors; `claim`, `ask`, `answer`, `release`, and `cancel` each check wave state and caller access before posting a marker.

## Connections

- `src/continuum/kernel/driver.ts`, `src/continuum/kernel/planning-driver.ts`, and `src/continuum/kernel/planning-session.machine.ts` import from `xstate`; other files in the module import the kernel only through `src/continuum/kernel/driver.ts` and the machine type modules.
- `src/continuum/actor-system.ts` imports from `../ship/review-continuum.machine.ts`; `src/continuum/jetstream-sink.ts` imports `publish` and `resolveEndpoint` from `../wiki/events.ts`; `src/continuum/kernel/planning-shadow.ts` imports from `../../claude/atomic.ts`, `../../host/completion-gate.ts`, and `../../host/progress.ts`, and loads `src/continuum/kernel/planning-driver.ts` via `require` only when the env flag enables it.
- `src/continuum/cli.ts` and `src/continuum/session.ts` import from `../ship/findings.ts`, `../ship/muse-verdict-comment.ts`, and `../ship/run.ts`; `src/continuum/log.ts` uses `node:zlib`; `src/continuum/kernel/planning-shadow.ts` uses `node:crypto`, `node:fs`, and `node:path`.

## Review notes

- Check that any new transition in `src/continuum/kernel/phase-state.machine.ts` or `src/continuum/kernel/planning-session.machine.ts` updates the corresponding record action, guards, version constant, and the restore validation in `src/continuum/kernel/planning-driver.ts`, since restore rebuilds snapshots without running machine guards.
- Check that `contextRefs` in `src/continuum/actor-system.ts` and the payload in `src/continuum/jetstream-sink.ts` still carry only the fields the code constructs, and that `continuumTransitionSubject` still folds characters outside `[A-Za-z0-9_-]` to `-`.
- Check shedding in `src/continuum/log.ts`: `continuumBlock` tries full encoding, then `shedNotes` at shrinking reason limits, then `dropOldestNodes`, which keeps the newest wave and updates `tried` and `heldUpTo` only for dropped waves.
- Check ordering and idempotency: `foldWaveComments` advancing `read`, the `WeakMap` replay cache in `src/continuum/log.ts` keyed on `entries.length`, and the `applied`/`kept` limits in `src/continuum/kernel/planning-driver.ts` all depend on entries and ids never being mutated in place.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/mcp/tool-host.ts`
- `src/claude/hook.ts`
- `src/host/omp.ts`
- `src/kb/build-node.ts`
- `src/ship/muse-ci.ts`
- `src/ship/review-node.ts`
- `src/substrate/dataplane-continuum.ts`

## Files

- `src/continuum/actor-system.ts`
- `src/continuum/cli.ts`
- `src/continuum/jetstream-sink.ts`
- `src/continuum/kernel/driver.ts`
- `src/continuum/kernel/phase-state.machine.ts`
- `src/continuum/kernel/planning-driver.ts`
- `src/continuum/kernel/planning-session.machine.ts`
- `src/continuum/kernel/planning-shadow.ts`
- `src/continuum/log.ts`
- `src/continuum/policy.ts`
- `src/continuum/render.ts`
- `src/continuum/session.ts`
- `src/continuum/waves.ts`
