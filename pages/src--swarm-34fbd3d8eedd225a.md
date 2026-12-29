<!-- openwiki:v1 {"module":"src/swarm","sourcesHash":"2c60831ec4e821976449004b15ac4ebc009fc1e2b7f6dc09aa5b1af8bdeeb3fd","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/swarm/classify.ts","src/swarm/contract.ts","src/swarm/lane.ts","src/swarm/omp-adapter.ts","src/swarm/pool.ts","src/swarm/step-commit.ts","src/swarm/teams.ts"]} -->
# src/swarm

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module integrates external AgentSwarm lanes with the host: planning, spawning, monitoring and stopping lanes, plus wire-contract, classification, worker-pool and step-commit helpers.

## Interface

- `src/swarm/teams.ts` exports the lane lifecycle: `resolveSwarmRoot`, `parseLaneArgs`, `parseStopArgs`, `isSdlcPrompt`, `planLanes`, `spawnLanes`, `spawnGuarded`, `filterSpawnable`, `liveLaneSnapshot`, `refuseDuplicatesAndOverCap`, `resolveStopTargets`, `stopLanes`, `laneStatus`, `orchStatusRunner`, and text/card formatters. `planLanes` builds per-brief `LanePlan` values; `spawnGuarded` composes live-check, duplicate/cap refusal and spawning.
- `src/swarm/classify.ts` exports `preflightClassify`, `buildClassifyArgv`, `ClassifyVerdict`/`ClassifyRun`/`ClassifySpawn` and `CLASSIFY_TIMEOUT_MS`; `teams.ts` calls it via `swarmClassifier` before spawning.
- `src/swarm/lane.ts` exports lane identity and locking: `briefDigest`, `laneBriefWithGraphId`, `workbookPaths`, `writeLaneFile`, `readLaneFile`, `liveLanes`, `findDuplicate`, `capRefusal`, `verifyLaneProcess`, `parseStatStartTicks`, `processIdentity` and `withLaneLock`; these are consumed mainly by `teams.ts`.
- `src/swarm/contract.ts` exports `WIRE_CONTRACT`, `SUPPORTED_WIRE_VERSIONS`, `CURRENT_WIRE_VERSION`, `validateWireVersion`, `wireStartupLine`, `idempotencyKeyFor`, `newDispatchReceipt` and `validateShape`; `omp-adapter.ts` calls `wireStartupLine` at creation and `step-commit.ts` calls the receipt helpers.
- `src/swarm/pool.ts` exports `createPool`, `drainPool`, `drainPoolAsync`, `createAdapterPoolRun`, `buildPoolTaskPrompt`, `selectSkillForStage`, `listAvailableSkills`, `resolveVendoredSkillsDir`, `hasWorkbookFrame` and `workbookFramePaths`; `teams.ts` uses `createPool`/`selectSkillForStage` on the poteto path.
- `src/swarm/omp-adapter.ts` exports `createOmpAdapter`, `resolveTimeoutMs`, `ADAPTER_DEFAULT_TIMEOUT_MS` and `ADAPTER_HARD_CEILING_MS`.
- `src/swarm/step-commit.ts` exports `createStepStore`, `commitStep`, `advanceStep`, `lastCommittedSeq`, `resumeFrom` and `CommitRefusedError`.

## Contracts

- `preflightClassify` in `src/swarm/classify.ts` never throws: exit `0` maps to `sdlc`, `2` to `skip`, timeout/`ENOENT`/other spawn or exit outcomes map to `unknown` with fixed reason strings; child environment is copied then passed through `dropJevKeys`, and only stderr matching `ModuleNotFoundError|ImportError` changes the reason.
- `validateWireVersion` in `src/swarm/contract.ts` requires `major.minor`, refuses unknown majors, and negotiates to `min(offered minor, highest supported minor for that major)`; `idempotencyKeyFor` throws on empty `unitId` and otherwise returns SHA-256 hex.
- `validateShape` returns all required fields for a non-object, else fields absent via `in`.
- `src/swarm/lane.ts` rejects malformed `lane.json` records (non-positive/non-integer pid, empty laneId, malformed workbooks) by returning `undefined`; `verifyLaneProcess` returns only `match`/`mismatch`/`unknown`, with Linux requiring `autonomous_run.py` in cmdline plus start-time within `START_TIME_TOLERANCE_MS` (10s). `withLaneLock` runs `fn` only when the lock directory and owner file are acquired, and returns `{held:false, reason}` otherwise.
- `src/swarm/pool.ts` clamps pool size into 1..8, blocks when no skills resolve or any rotated stage lacks an exact skill/disk match, and marks skill-less tasks `verification-failed` with `attempts: 0` without invoking `run`.
- `src/swarm/omp-adapter.ts` returns `{ok:false, reason}` for non-absolute or escaping `skillPath`, missing `SKILL.md`, empty prompt, missing kickoff first line, pre-aborted signal, timeout, or unbound runner; `resolveTimeoutMs` clamps positive deadlines to `ADAPTER_HARD_CEILING_MS`.
- `src/swarm/step-commit.ts` requires per-unit sequences contiguous from 1, digest over canonical JSON of `{unitId, stepSeq, payload}`, and receipt unit/idempotency match in `createStepStore`; `commitStep` replays identical payload as a no-op returning the existing entry and throws `CommitRefusedError` on gaps or changed payload, and `advanceStep` throws when no entry exists.
- `src/swarm/teams.ts` enforces `TEAMS_MAX_LANES` (6), refuses duplicate digests in the same `cwd` and over-cap plans inside `spawnGuarded` under `withLaneLock`, and `stopLanes` signals `-pid` only after a fresh `match` verdict, re-checking during the grace period.

## Connections

- Node built-ins across files: `node:child_process`, `node:crypto`, `node:fs`, `node:path`, `node:url`, `node:util`.
- `src/swarm/classify.ts` and `src/swarm/teams.ts` depend on `dropJevKeys` from `../route-defaults.ts`; `classify.ts` executes `python3 -c` importing `swarm.signal_detector.classify` with `cwd` set to the Swarm checkout.
- `src/swarm/lane.ts` depends on `writeFileAtomic` from `../claude/atomic.ts` and `isRecord` from `../shared.ts`; it reads `/proc/<​pid>/cmdline`, `/proc/<​pid>/stat`, `/proc/stat` and falls back to `ps`.
- `src/swarm/teams.ts` depends on `buildBlock` from `../cursor/pstack.ts`, `clip` from `../resilience/limits.ts`, `collapseWhitespace`/`isRecord` from `../shared.ts`, and the sibling `classify.ts`, `lane.ts`, `pool.ts`; it invokes `hooks/autonomous_run.py` and `scripts/orch_status.py` from the configured Swarm root.
- `src/swarm/omp-adapter.ts` depends on `redactSecrets` from `../redact.ts`, `withRetry`/`isTransientFailure`/`unwrapRetryError` from `../resilience/retry.ts`, `abortableSleep` from `../resilience/sleep.ts`, `isAbortError` from `../shared.ts`, plus sibling `pool.ts` and `contract.ts`.
- `src/swarm/pool.ts` depends only on the `OmpAdapter` type from `omp-adapter.ts` plus filesystem/path/url built-ins; `src/swarm/step-commit.ts` depends on `contract.ts`.

## Review notes

- Check any change to brief composition in `planLanes` against `filterSpawnable`, which classifies the exact final `laneBrief`, and against `briefDigest` normalization in `lane.ts`.
- Check changes to exit-code, timeout or env handling in `classify.ts` for verdict drift; reasons must remain fixed strings derived from codes, not captured output.
- Check `validateWireVersion`, `WIRE_CONTRACT` and callers in `omp-adapter.ts`/`step-commit.ts` together: version negotiation, receipt stamping and store validation must stay consistent.
- Check lock changes in `lane.ts` for the recovery predicates (dead owner, recycled-pid identity mismatch, ownerless age, takeover staleness) and for release only when the owner file still names the current process.
- Check stop/status changes in `teams.ts` for fresh verification before each signal, `unknown` never treated as gone, and bounded concurrency/discovery behaviour.
- Check pool/adapter changes for exact-skill routing with no fallback, workbook-frame gating, timeout clamping and retry bounds.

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
- `src/swarm/pool.ts`
- `src/swarm/step-commit.ts`
- `src/swarm/teams.ts`
