<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"5d39b1635a5bfec08daa04525acec127d4ff5e0959a290893a606a1c0636beb8","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/continuum/cli.ts","src/continuum/kernel/driver.ts","src/continuum/kernel/phase-state.machine.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module maintains one append-only, per-pull-request log of review rounds, fix attempts, and waves, and coordinates handing a PR from the CI fixer to an AI surface or the owner.

## Interface

`src/continuum/kernel/phase-state.machine.ts` exports `phaseStateMachine`, `PhaseEvent`, `PhaseContext`, `PhaseTransitionRecord`, and `PHASE_MACHINE_VERSION`. `src/continuum/kernel/driver.ts` exports `createPhaseNode`, `PhaseNode`, and `PhaseState`; `src/continuum/log.ts` calls `createPhaseNode` when replaying entries. `src/continuum/log.ts` also exports `SURFACES`, `isSurfaceId`, `isWaveAssignee`, `assigneeName`, `createContinuum`, `foldContinuum`, `appendEntry`, `continuumBlock`, `parseContinuum`, `CONTINUUM_MARKER`, and the `ReviewContinuum`, `ContinuumEntry`, `NewEntry`, and `NodeView` types.

`src/continuum/policy.ts` exports `stallSignal`, `waveSurfaces`, `waveLimits`, `nextAssignee`, `DEFAULT_WAVE_LIMITS`, and supporting evidence and limit types. `src/continuum/waves.ts` exports `openWave`, `recordRound`, `recordFix`, `proposeWave`, `withdrawWave`, `landWave`, `buildWaveMarker`, `parseWaveMarker`, `waveAccess`, `mayRelease`, `foldWaveComments`, `crossRepositoryQuery`, and `forkAnswer`. `src/continuum/session.ts` exports `createContinuumSession`, `continuumEnabled`, `WAVE_LABEL_PREFIX`, and the `ContinuumSession` interface used by the driver. `src/continuum/render.ts` exports `plain`, `oneLine`, `renderTrace`, `WAVE_RULES`, and `continuumSection`. `src/continuum/cli.ts` exports `runWaveCli` and `CliDeps`; its `import.meta.main` block wires `defaultRun`, `process.env`, `Date.now`, and `console.log`.

## Contracts

The phase machine in `src/continuum/kernel/phase-state.machine.ts` starts at `proposed` and allows `ACTIVATE`, `GATE`, `GATE_APPROVE`, `GATE_REJECT`, `LAND`, `HOLD`, `BLOCK`, `RESUME`, and `REPROPOSE` only from the states encoded in its transition table; `landed` is final. `LAND` requires a non-empty `evidenceRef` through the `hasEvidence` guard. Holds record `holdOrigin`, and `RESUME` returns to `gated` when the origin was `gated`, otherwise to `active`.

`src/continuum/log.ts` derives node state only by replaying entries through the kernel. `appendEntry` normalizes whitespace, clips notes to 240 code points, assigns the next `seq`, and returns `false` without mutating the log when the kernel refuses an entry or an `OPEN` duplicates a node. `parseContinuum` uses only the last `review-continuum:v1` block, checks `version`, `repo`, `pr`, and entry fields against `ENTRY_TYPES` and a node-name pattern, replays valid entries, and returns `undefined` on decompression, JSON, or shape failure. `continuumBlock` gzip-encodes and base64-encodes the log, then sheds notes and drops oldest nodes until the encoded block fits 16,000 characters or no further drop is possible.

`src/continuum/waves.ts` treats only the first line of a comment as a marker. `foldWaveComments` processes comments in ascending `id` order, advances `seen`, skips markers at or below `read`, and stops without advancing `read` when access lookup fails or a release cannot yet determine fork status. `proposeWave` returns `undefined` when the surface order is empty, a wave is already open, or fork status is `undefined`. `src/continuum/cli.ts` throws `WaveError` for invalid targets, missing flags, wrong assignee or state, insufficient access, and failed `gh` calls; `runWaveCli` returns `1` for `WaveError`, `2` for an unknown verb, and rethrows other errors.

## Connections

`src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts` depend on `xstate`. `src/continuum/log.ts` depends on `node:zlib` for gzip encoding. `src/continuum/cli.ts` imports `isOpenForScoring` and `parseLedgerFromComment` from `../ship/findings.ts`, `readVerdictCommentBody` from `../ship/muse-verdict-comment.ts`, and `defaultRun` and `Run` from `../ship/run.ts` and `../ship/types.ts`. It invokes `gh` for comments, collaborator permissions, PR searches, labels, checks, and fork status. `src/continuum/session.ts` reads `ULTRATHINK_REVIEW_CONTINUUM`, and `src/continuum/policy.ts` reads `ULTRATHINK_WAVE_SURFACES` and `ULTRATHINK_WAVE_STALL_ROUNDS`.

## Review notes

Check that any new entry type is handled in `toPhaseEvent`, `ENTRY_TYPES`, marker folding, and rendering. Check replay caching in `src/continuum/log.ts` when entries are mutated, shed, or dropped, especially preservation of `tried` and `heldUpTo`. Check `read` and `seen` advancement in `foldWaveComments` for out-of-order, undecidable, or spent markers. Check access handling for `claim`, `ask`, `answer`, `release`, and `cancel` in both `src/continuum/waves.ts` and `src/continuum/cli.ts`, and verify that label changes after a posted marker remain best-effort.

<!-- openwiki:generated -->

## Used by

- `src/ship/muse-ci.ts`
- `src/ship/review-node.ts`

## Files

- `src/continuum/cli.ts`
- `src/continuum/kernel/driver.ts`
- `src/continuum/kernel/phase-state.machine.ts`
- `src/continuum/log.ts`
- `src/continuum/policy.ts`
- `src/continuum/render.ts`
- `src/continuum/session.ts`
- `src/continuum/waves.ts`
