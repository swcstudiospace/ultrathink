<!-- openwiki:v1 {"module":"src/swarm","sourcesHash":"c33b7cc820bf7506910a355d4710aeb60fcdb4a1da8901ec389ea9589e13ad7e","sourceSha":"01ee1eb464e985fc91c8dd2fc02a03143f0d0b65","sources":["src/swarm/classify.ts","src/swarm/contract.ts","src/swarm/lane.ts","src/swarm/omp-adapter.ts","src/swarm/plan-compile.ts","src/swarm/pool.ts","src/swarm/step-commit.ts","src/swarm/teams.ts"]} -->
# src/swarm

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements Swarm lane planning, classification, spawning, status and stopping, plus its wire contract, worker pool, Omp adapter, plan compilation and step store.

## Interface (exported names and what calls them)

- `src/swarm/classify.ts`: `preflightClassify`, `buildClassifyArgv`, `CLASSIFY_TIMEOUT_MS`, and the `ClassifyVerdict`/`ClassifyRun`/`ClassifySpawn` types. Within the sources shown, `src/swarm/teams.ts` wraps `preflightClassify` as `swarmClassifier`.
- `src/swarm/contract.ts`: `WIRE_CONTRACT`, `SUPPORTED_WIRE_VERSIONS`, `CURRENT_WIRE_VERSION`, `validateWireVersion`, `wireStartupLine`, `idempotencyKeyFor`, `newDispatchReceipt`, `validateShape`, and related types. `src/swarm/omp-adapter.ts` calls `wireStartupLine`; `src/swarm/step-commit.ts` calls `idempotencyKeyFor` and `newDispatchReceipt`.
- `src/swarm/lane.ts`: `workbookPaths`, `briefDigest`, `laneBriefWithGraphId`, `writeLaneFile`, `readLaneFile`, `liveLanes`, `findDuplicate`, `capRefusal`, `parseStatStartTicks`, `verifyLaneProcess`, `processIdentity`, `withLaneLock`, `STOP_HINT`, `START_TIME_TOLERANCE_MS`, `LANE_LOCK_BUSY`, and lane/lock types. `src/swarm/teams.ts` is the shown caller.
- `src/swarm/omp-adapter.ts`: `createOmpAdapter`, `resolveTimeoutMs`, `ADAPTER_DEFAULT_TIMEOUT_MS`, `ADAPTER_HARD_CEILING_MS`, and adapter call/runner/deps types. `src/swarm/pool.ts` consumes the `OmpAdapter` type only; no other shown file calls `createOmpAdapter`.
- `src/swarm/plan-compile.ts`: `compilePlanToSwarm` and the `SwarmTask`/`SwarmTaskGraph` types. No shown file calls it.
- `src/swarm/pool.ts`: `resolveVendoredSkillsDir`, `listAvailableSkills`, `workbookFramePaths`, `hasWorkbookFrame`, `selectSkillForStage`, `createPool`, `drainPool`, `drainPoolAsync`, `buildPoolTaskPrompt`, `createAdapterPoolRun`, `STAGE_SKILLS`, pool-size/attempt constants and pool types. `src/swarm/teams.ts` calls `createPool` and `selectSkillForStage`; `src/swarm/omp-adapter.ts` calls `resolveVendoredSkillsDir`.
- `src/swarm/step-commit.ts`: `createStepStore`, `commitStep`, `advanceStep`, `lastCommittedSeq`, `resumeFrom`, `CommitRefusedError`, and store/entry/input/resume types. No shown file calls them.
- `src/swarm/teams.ts`: `resolveSwarmRoot`, `swarmRootMessage`, `maxLanes`, `parseStopArgs`, `parseLaneArgs`, `isSdlcPrompt`, `potetoWorkerFirstLine`, `hasPotetoFirstLine`, `prependPotetoKickoff`, `requiredWorkbooksBlock`, `planLanes`, `spawnLanes`, `laneDirs`, `allLaneDirs`, `pidAlive`, `parseEtimeSeconds`, `signalAliveMatchingStart`, `swarmClassifier`, `filterSpawnable`, `liveLaneSnapshot`, `refuseDuplicatesAndOverCap`, `spawnGuarded`, `stopGraceMs`, `resolveStopTargets`, `stopLanes`, `laneStatus`, `orchStatusRunner`, `formatLaneHandles`, `formatLaneStatusText`, `toSwarmSpawnCard`, `toSwarmStatusCard`, lane constants and types. No shown caller imports it.

## Contracts (invariants and failure behaviour the code enforces)

- `src/swarm/classify.ts`: `preflightClassify` never throws in its own body; exit `0` maps to `sdlc`, `2` to `skip`, timeout/`ENOENT`/spawn errors/other exits to `unknown` with fixed reasons. Stderr is tested only against `ModuleNotFoundError|ImportError`; brief text is passed as a `python3 -c` argv element to `swarm.signal_detector.classify` with `cwd` set to the Swarm root.
- `src/swarm/contract.ts`: the pinned version is `1.0`; `validateWireVersion` accepts only `major.minor`, requires a matching major, and negotiates to `min(offered minor, highest supported minor in that major)`. `wireStartupLine` and `newDispatchReceipt` throw `WireVersionError` on refusal. `idempotencyKeyFor` throws on an empty unit id and otherwise returns SHA-256 hex. `validateShape` returns missing required fields, or all of them for a non-record.
- `src/swarm/lane.ts`: `writeLaneFile` writes only the enumerated `LaneRecord` keys via `writeFileAtomic` at mode `0600`; `readLaneFile` returns `undefined` for missing, unparseable or malformed records, including malformed workbooks. `briefDigest` trims, collapses whitespace and lowercases before hashing. `verifyLaneProcess` returns only `match`, `mismatch` or `unknown`; on Linux a `match` requires `autonomous_run.py` in `/proc/<​pid>/cmdline` and a process start within `START_TIME_TOLERANCE_MS` of `startedAt`. `withLaneLock` returns `{held:false, reason}` without running `fn` when the lock stays busy or cannot be taken or stamped, and recovers only dead/recycled owners or sufficiently old ownerless locks.
- `src/swarm/omp-adapter.ts`: `createOmpAdapter` runs `wireStartupLine(deps.wireVersion)` at construction. `invoke` returns `{ok:false, reason}` for a non-absolute or escaping `skillPath`, missing `SKILL.md`, empty prompt, missing poteto kickoff first line, or an already-aborted signal. Timeouts are clamped to `ADAPTER_HARD_CEILING_MS`; failures are returned as redacted, length-capped reasons.
- `src/swarm/plan-compile.ts`: dependency ids outside the graph are filtered from both depth computation and output `dependsOn`; a dependency cycle throws an `Error` naming the cycle path. `wave` is dependency depth and `waves` is max wave plus one, or `0` for no tasks.
- `src/swarm/pool.ts`: pool size is clamped to `1..8`; `createPool` returns a `blocked` result when no skills resolve or any rotated stage has no selected skill. `selectSkillForStage` returns `null` when the poteto-mode frame is missing or no stage skill is present. Drains retry to `pool.maxAttempts`, then report `degraded`; a stage without an exact skill reports `verification-failed` with zero attempts and does not call `run`.
- `src/swarm/step-commit.ts`: digests are SHA-256 over canonical JSON of `{unitId, stepSeq, payload}`. `createStepStore` rejects bad ids/sequences, digest mismatches, receipt mismatches and per-unit sequence gaps with `CommitRefusedError`. `commitStep` returns the existing entry for an identical replay and throws for a different payload at the same sequence or a sequence past `last + 1`; `advanceStep` throws when no entry exists.
- `src/swarm/teams.ts`: `resolveSwarmRoot` requires an absolute existing checkout containing `hooks/autonomous_run.py`. `planLanes` throws for missing/relative required workbooks and for a blocked poteto pool or unmatched poteto stage skill. `filterSpawnable` refuses `skip` verdicts and keeps `unknown` verdicts with one note. `spawnGuarded` refuses every plan when the lane lock is not held. `stopLanes` signals only after a `match` verdict, sends `SIGTERM` to the process group, polls, then sends `SIGKILL` only after another `match`.

## Connections (what it depends on)

Node built-ins (`node:child_process`, `node:crypto`, `node:fs`, `node:path`, `node:url`, `node:util`) across the files. Internal non-swarm imports shown are `dropJevKeys` from `src/route-defaults.ts` (named relatively as `../route-defaults.ts`), `writeFileAtomic` from `../claude/atomic.ts`, helpers from `../shared.ts`, `buildBlock`/`PstackInput` from `../cursor/pstack.ts`, `redactSecrets` from `../redact.ts`, retry/sleep/limit helpers from `../resilience/`, and `NodeKind`/`ThoughtGraph` types from `../think/types.ts`. External processes invoked are `python3` (`swarm.signal_detector.classify`, `hooks/autonomous_run.py`, `scripts/orch_status.py`) and `ps`; filesystem state is read under lane state directories and the vendored `adapters/pstack/skills` tree.

## Review notes (what to check when it changes)

- Check any change to exit-code, stderr or timeout handling in `src/swarm/classify.ts` against the fixed `unknown` reasons, and confirm brief text still travels as argv, not shell input.
- Check wire changes in `src/swarm/contract.ts` for major-version refusal, negotiated-minor behaviour, and every shape's `requiredFields` list; check receipt changes against `src/swarm/step-commit.ts` validation.
- Check `lane.json`, lock and pid-verification changes in `src/swarm/lane.ts` together with `liveLaneSnapshot`, `spawnGuarded` and `stopLanes` in `src/swarm/teams.ts`, because liveness, cap counting and signalling all consume the same verdicts.
- Check adapter changes for the path-containment, kickoff-first-line and timeout-clamp order in `validateCall`/`resolveTimeoutMs`, and pool changes for any path that could select a skill other than the stage's exact match.
- Check step-store changes for canonical-JSON stability, per-unit contiguity from `1`, and the identical-replay versus different-payload distinction.

<!-- openwiki:generated -->

## Used by

- `src/claude/atomic.ts`
- `src/host/claim.ts`
- `src/host/duet-run.ts`
- `src/host/grokbot.ts`
- `src/host/omp-lanes.ts`
- `src/host/omp-render.ts`
- `src/kb/code-index.ts`
- `src/mcp/store.ts`
- `src/pstack/subagents.ts`
- `src/retention/prune.ts`
- `src/stack/summary.ts`
- `src/stack/swarm.ts`

## Files

- `src/swarm/classify.ts`
- `src/swarm/contract.ts`
- `src/swarm/lane.ts`
- `src/swarm/omp-adapter.ts`
- `src/swarm/plan-compile.ts`
- `src/swarm/pool.ts`
- `src/swarm/step-commit.ts`
- `src/swarm/teams.ts`
