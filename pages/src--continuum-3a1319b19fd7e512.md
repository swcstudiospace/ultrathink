<!-- openwiki:v1 {"module":"src/continuum","sourcesHash":"90ff1b2794f846ec8423e278f4a8193f81033ea0c54b63bfa701d0bc33b01273","sourceSha":"576221551a42296649ed18c35072f6e06c8b0818","sources":["src/continuum/cli.ts","src/continuum/kernel/driver.ts","src/continuum/kernel/phase-state.machine.ts","src/continuum/kernel/planning-driver.ts","src/continuum/kernel/planning-session.machine.ts","src/continuum/kernel/planning-shadow.ts","src/continuum/log.ts","src/continuum/policy.ts","src/continuum/render.ts","src/continuum/session.ts","src/continuum/waves.ts"]} -->
# src/continuum

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module maintains a per-PR append-only review continuum, coordinates handing a stalled PR between the CI fixer, AI surfaces, and the owner, and isolates the underlying state machines.

## Interface

- In `src/continuum/cli.ts`, `runWaveCli(argv, deps)` implements `list`, `show`, `claim`, `ask`, `answer`, `release`, and `cancel`; it is invoked from that file's `import.meta.main` block with `defaultRun`, `process.env`, `Date.now`, and `console.log`. `CliDeps` injects command execution, environment, time, and output.
- In `src/continuum/log.ts`, `createContinuum`, `appendEntry`, `foldContinuum`, `continuumBlock`, and `parseContinuum` define the persisted log; `SURFACES`, `isSurfaceId`, `isWaveAssignee`, and `assigneeName` define wave assignees. These are called by `src/continuum/waves.ts`, `src/continuum/session.ts`, `src/continuum/render.ts`, and `src/continuum/cli.ts`.
- In `src/continuum/waves.ts`, `openWave`, `recordRound`, `recordFix`, `proposeWave`, `withdrawWave`, `landWave`, `buildWaveMarker`, `parseWaveMarker`, `foldWaveComments`, `waveAccess`, `mayRelease`, `crossRepositoryQuery`, and `forkAnswer` are called by `src/continuum/session.ts` and `src/continuum/cli.ts`.
- In `src/continuum/session.ts`, `createContinuumSession` returns an object with `continuum`, `wave()`, `review()`, `stall()`, `fix()`, `waveOut()`, `heldByWave()`, `land()`, `labels()`, and `render()`; `continuumEnabled` and `WAVE_LABEL_PREFIX` are also exported.
- In `src/continuum/policy.ts`, `stallSignal`, `waveSurfaces`, `waveLimits`, `nextAssignee`, and `DEFAULT_WAVE_LIMITS` are used by `src/continuum/session.ts` and `src/continuum/cli.ts`. In `src/continuum/render.ts`, `plain`, `oneLine`, `renderTrace`, `continuumSection`, and `WAVE_RULES` are used by `src/continuum/cli.ts` and `src/continuum/session.ts`.
- In `src/continuum/kernel/driver.ts`, `createPhaseNode` wraps `phaseStateMachine` from `src/continuum/kernel/phase-state.machine.ts` and is called by the replay logic in `src/continuum/log.ts`.
- In `src/continuum/kernel/planning-driver.ts`, `createPlanningSession` wraps `planningSessionMachine` from `src/continuum/kernel/planning-session.machine.ts`; that file also exports `planningNodeMachine`, `isRunnableGraph`, `GATE_PROJECTION`, `PLANNING_LIMITS`, and `PLANNING_MACHINE_VERSION`. In `src/continuum/kernel/planning-shadow.ts`, `planningShadow` dynamically requires `createPlanningSession` when enabled.

## Contracts

- `src/continuum/kernel/phase-state.machine.ts` allows `proposed -> active`, `active -> gated|landed|held`, `gated -> active|held`, and `held -> gated|active|proposed`; `landed` is final. `LAND` requires a non-empty `evidenceRef`; `RESUME` returns to `active` or `gated` according to `holdOrigin`. `createPhaseNode().send()` returns `null` and changes nothing when `actor.can(event)` is false.
- `appendEntry` in `src/continuum/log.ts` normalizes notes to single-spaced text clipped to 240 code points, assigns the next `seq`, and returns `false` without recording kernel-refused entries. `parseContinuum` uses only the last `review-continuum:v1` block, enforces version `1`, node and entry-type patterns, gzip/base64 decoding, and a 1,000,000-byte inflate limit, returning `undefined` on unusable input.
- `continuumBlock` limits the encoded block to 16,000 characters by shedding older notes and then oldest nodes; shedding dropped surface waves records `tried` and `heldUpTo`, and the newest wave is retained by `dropOldestNodes`.
- In `src/continuum/waves.ts`, at most the last non-`landed`, non-`held` wave returned by `openWave` is active. Markers count only on a comment's first line and must match `wave-\d{1,6}`. `foldWaveComments` processes comments in ascending `id` order, advances `seen`/`read`, stops when access or fork status is undecided, spends markers that do not fit current state, requires maintainer access for `answer`/`cancel`, and restricts `claim` to a `proposed` wave with matching surface. `proposeWave` returns `undefined` when a wave is open, surfaces are off, or fork status is `undefined`.
- In `src/continuum/policy.ts`, `stallSignal` returns `undefined` for fewer than two scores and otherwise checks recurrence, then pattern, then stalled, using defaults of 3, 3, and 3. In `src/continuum/kernel/planning-session.machine.ts`, `isRunnableGraph` rejects empty, oversized, duplicate, missing-dependency, or cyclic graphs; `PASS` requires non-empty evidence within `PLANNING_LIMITS.evidence`; a `needsModel` node accepts `NODE_DONE` only with `fallback: true`.
- `createPlanningSession` in `src/continuum/kernel/planning-driver.ts` returns `"duplicate"` for remembered event ids, `"refused"` when the chart or target node cannot accept an event, bounds remembered applied ids to 1024, and refuses `REPLAN` once 1024 loop ids are kept. Snapshot restore validates machine version and stored state/context/children relationships and throws on malformed data; negative `inactivityMs` throws `RangeError`.
- `runWaveCli` in `src/continuum/cli.ts` validates `owner/repo` and a positive integer PR number, returns `2` for unknown verbs, returns `1` with a `WaveError` message for actionable refusals, and rethrows non-`WaveError` exceptions. `claim` requires a `proposed` wave for the named surface, `ask` requires `active`, `answer` requires `gated`, and `release` rejects `owner`. After `release` or `cancel` posts its marker, label-update failure is reported by output text but does not change the exit code.

## Connections

- `src/continuum/cli.ts` depends on `src/ship/findings.ts`, `src/ship/muse-verdict-comment.ts`, `src/ship/run.ts`, and `src/ship/types.ts`, and invokes `gh` for comments, permissions, search, labels, checks, and posting.
- `src/continuum/log.ts` depends on `node:zlib` and `src/continuum/kernel/driver.ts`; `src/continuum/kernel/driver.ts` and `src/continuum/kernel/phase-state.machine.ts` are the phase-machine boundary around `xstate`.
- `src/continuum/kernel/planning-driver.ts`, `src/continuum/kernel/planning-session.machine.ts`, and `src/continuum/kernel/planning-shadow.ts` also use `xstate`; the shadow additionally uses `node:crypto`, `node:fs`, `node:path`, `src/claude/atomic.ts`, `src/host/completion-gate.ts`, and `src/host/progress.ts`.
- `src/continuum/session.ts` composes `src/continuum/log.ts`, `src/continuum/policy.ts`, `src/continuum/render.ts`, and `src/continuum/waves.ts`; no file outside the listed sources is shown calling `createContinuumSession`.

## Review notes

- When changing transitions, check both the XState table and every `toPhaseEvent` mapping in `src/continuum/log.ts`, plus restore validation in `src/continuum/kernel/planning-driver.ts` when planning states, limits, or context fields change.
- When changing log shedding or parsing, verify `seq` continuity, `tried`/`heldUpTo` preservation, comment-window bounds in `heldByWave`, and behavior when `parseContinuum` drops entries during replay.
- When changing markers or access rules, test ordering in `foldWaveComments`: an undecidable marker must block later markers, spent markers must not advance wrongly, and `read`/`seen` must remain monotonic.
- When changing `src/continuum/cli.ts`, verify access is checked before posting, `show` reads only the stored log, and post-marker label failures cannot cause a retry to act on the next wave.
- When changing `src/continuum/kernel/planning-shadow.ts`, preserve its non-throwing outer boundary, `ULTRATHINK_STATECHART=shadow` gating, file-size caps, and restore/divergence accounting.

<!-- openwiki:generated -->

## Used by

- `services/ultrathink/mcp/tool-host.ts`
- `src/claude/hook.ts`
- `src/host/omp.ts`
- `src/ship/muse-ci.ts`
- `src/ship/review-node.ts`

## Files

- `src/continuum/cli.ts`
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
