<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"17b6ee88b9a8eeae988b23da3f04fdfbda412827e82d1188b07bfd53adf381fd","sourceSha":"499bc2db5916e4fece1628f9a070752a298f2a52","sources":["src/continuum/cli.ts","src/continuum/kernel/driver.ts","src/continuum/kernel/phase-state.machine.ts","src/continuum/kernel/planning-driver.ts","src/continuum/kernel/planning-session.machine.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/continuum` maintains one append-only log per pull request of review rounds, fix attempts and waves, derives each node's state from that log, and decides when work passes from the automated loop to a surface or the owner.

## Interface

- `src/continuum/log.ts` exports `SURFACES`, `SurfaceId`, `WaveAssignee`, `isSurfaceId`, `isWaveAssignee`, `assigneeName`, `ContinuumEntry`, `ReviewContinuum`, `NodeView`, `createContinuum`, `foldContinuum`, `appendEntry`, `CONTINUUM_MARKER`, `continuumBlock` and `parseContinuum`. It is called by `src/continuum/waves.ts`, `src/continuum/session.ts`, `src/continuum/render.ts` and `src/continuum/cli.ts`.
- `src/continuum/kernel/phase-state.machine.ts` exports `PHASE_MACHINE_VERSION`, `PhaseTransitionRecord`, `PhaseContext`, `PhaseEvent` and `phaseStateMachine`; `src/continuum/kernel/driver.ts` wraps it as `PhaseState`, `PhaseNode` and `createPhaseNode`, which `src/continuum/log.ts` replays entries through.
- `src/continuum/kernel/planning-session.machine.ts` exports `PLANNING_MACHINE_VERSION`, `PLANNING_LIMITS`, `PlanningState`, `GATE_PROJECTION`, `PlanningCommand`, `isRunnableGraph`, `planningNodeMachine` and `planningSessionMachine`; `src/continuum/kernel/planning-driver.ts` wraps it as `PlanningSession` and `createPlanningSession`.
- `src/continuum/policy.ts` exports `WaveTrigger`, `RaisedFinding`, `RoundScore`, `StallEvidence`, `WaveLimits`, `DEFAULT_WAVE_LIMITS`, `StallSignal`, `stallSignal`, `waveSurfaces`, `waveLimits` and `nextAssignee`, used by `src/continuum/session.ts`, `src/continuum/waves.ts` and `src/continuum/cli.ts`.
- `src/continuum/waves.ts` exports `openWave`, `recordRound`, `recordFix`, `WaveProposal`, `proposeWave`, `withdrawWave`, `landWave`, `MarkerVerb`, `WaveMarker`, `buildWaveMarker`, `parseWaveMarker`, `WaveComment`, `WaveAccess`, `waveAccess`, `FoldOptions`, `mayRelease`, `foldWaveComments`, `crossRepositoryQuery` and `forkAnswer`.
- `src/continuum/session.ts` exports `WAVE_LABEL_PREFIX`, `ContinuumSession`, `ContinuumSessionInput`, `continuumEnabled` and `createContinuumSession`, composing `src/continuum/log.ts`, `src/continuum/policy.ts`, `src/continuum/waves.ts` and `src/continuum/render.ts` for one driver run.
- `src/continuum/render.ts` exports `plain`, `oneLine`, `renderTrace`, `WAVE_RULES` and `continuumSection`.
- `src/continuum/cli.ts` exports `CliDeps` and `runWaveCli`, handling `list`, `show`, `claim`, `ask`, `answer`, `release` and `cancel`; when run as main it wires `defaultRun`, `process.env`, `Date.now` and `console.log`.

## Contracts

- In `src/continuum/kernel/phase-state.machine.ts`, states are `proposed`, `active`, `gated`, `held` and `landed`; `landed` is final, `LAND` requires a non-empty `evidenceRef`, and `RESUME` from `held` returns to `gated` when `holdOrigin` is `gated`, otherwise `active`. `createPhaseNode.send` in `src/continuum/kernel/driver.ts` returns `null` and changes nothing when the machine refuses an event.
- `appendEntry` in `src/continuum/log.ts` collapses note whitespace, clips notes to 240 code points, assigns `seq` from the last entry, and records nothing when replay refuses the entry, including a duplicate `OPEN`. `parseContinuum` takes only the last `review-continuum:v1` block, caps inflation at 1,000,000 bytes, validates node ids, entry types and optional fields, and returns `undefined` on any unusable input. `continuumBlock` sheds notes then oldest nodes to fit 16,000 encoded characters, recording `tried` and `heldUpTo` for shed surface waves.
- `src/continuum/waves.ts` treats at most one non-`landed`, non-`held` wave as open. A marker counts only as a comment's first line matching the marker pattern; `foldWaveComments` processes undecided comments in id order, advances `seen` and `read`, and stops at the first marker whose author's access cannot be determined. `claim`, `ask`, `answer`, `release` and `cancel` are gated by wave state, assignee and `WaveAccess`; `answer` and `cancel` require `maintainer`.
- `src/continuum/cli.ts` validates `owner/repo` and a positive integer PR number, throws `WaveError` for actionable refusals (exit 1, no stack), returns 2 with usage for an unknown verb, and rethrows non-`WaveError` errors. `release` and `cancel` post the marker before attempting label changes and report label failure without reporting overall failure.
- `createPlanningSession` in `src/continuum/kernel/planning-driver.ts` returns `duplicate` for remembered ids, `refused` when the chart or target node refuses an event, and remembers at most 1,024 applied ids and 1,024 kept loop ids. Restoring validates version, state shape, graph, settled/degraded consistency and node snapshots, throwing on malformed data. `isRunnableGraph` rejects empty, oversized, duplicate, missing-dependency or cyclic graphs.

## Connections

- `src/continuum/kernel/driver.ts` and `src/continuum/kernel/planning-driver.ts` are the only shown importers of `xstate`; `src/continuum/log.ts` also imports `node:zlib` for gzip encoding.
- `src/continuum/cli.ts` depends on `../ship/findings.ts`, `../ship/muse-verdict-comment.ts`, `../ship/run.ts` and `../ship/types.ts`, and shells out through the injected `Run` to `gh` for comments, permissions, search, labels and checks.
- `src/continuum/kernel/planning-session.machine.ts` imports only the `GateState` type from `../../host/completion-gate.ts`. Behaviour is configured by `ULTRATHINK_WAVE_SURFACES`, `ULTRATHINK_WAVE_STALL_ROUNDS` and `ULTRATHINK_REVIEW_CONTINUUM` via `src/continuum/policy.ts` and `src/continuum/session.ts`.

## Review notes

- Any change to the transition table in `src/continuum/kernel/phase-state.machine.ts` or to `EntryType` mapping in `src/continuum/log.ts` affects replay of already-stored logs; check `parseContinuum`, `appendEntry` and old entries still fold identically.
- Check marker ordering, `read`/`seen` advancement and the break-on-undecidable rule in `foldWaveComments` together, and the fork case where `ownerOnly()` returns `undefined`, which blocks `proposeWave` and defers `release`.
- In `src/continuum/cli.ts`, verify access checks happen before posting, that `show` uses only the stored log, and that post-then-label ordering in `release`/`cancel` is preserved.
- In `src/continuum/kernel/planning-driver.ts`, test restore validation against every `PlanningState`, the `tot` node-actor lifetime, and duplicate/refused handling at the id limits; keep `GATE_PROJECTION` in step with new planning states.

<!-- openwiki:generated -->

## Used by

- `src/ship/muse-ci.ts`
- `src/ship/review-node.ts`

## Files

- `src/continuum/cli.ts`
- `src/continuum/kernel/driver.ts`
- `src/continuum/kernel/phase-state.machine.ts`
- `src/continuum/kernel/planning-driver.ts`
- `src/continuum/kernel/planning-session.machine.ts`
- `src/continuum/log.ts`
- `src/continuum/policy.ts`
- `src/continuum/render.ts`
- `src/continuum/session.ts`
- `src/continuum/waves.ts`
