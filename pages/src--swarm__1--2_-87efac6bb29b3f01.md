<!-- openwiki:v1 {"module":"src/swarm (1/2)","sourcesHash":"ce4983ec631426b43ee3da5304691201cafdcfb2f7b1af0887c3771d2fff85a5","sourceSha":"221ecd476277ed281415fec046f714415b8c187b","sources":["src/swarm/classify.ts","src/swarm/contract.ts","src/swarm/drain-budget.ts","src/swarm/lane.ts","src/swarm/lease.ts","src/swarm/omp-adapter.ts","src/swarm/pool.ts","src/swarm/queue.ts","src/swarm/reservation.ts","src/swarm/step-commit.ts"]} -->
# src/swarm (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements Swarm lane admission, wire validation, worker-pool execution, and crash-safe dispatch state.

## Interface

- `src/swarm/classify.ts` exports `ClassifyVerdict`, `ClassifyRun`, `ClassifySpawn`, `CLASSIFY_TIMEOUT_MS`, `buildClassifyArgv`, and `preflightClassify`; no caller is shown in the given sources.
- `src/swarm/contract.ts` exports `WIRE_CONTRACT`, `SUPPORTED_WIRE_VERSIONS`, `CURRENT_WIRE_VERSION`, `validateWireVersion`, `wireStartupLine`, `idempotencyKeyFor`, `newDispatchReceipt`, `validateShape`, and related types. `src/swarm/omp-adapter.ts` calls `wireStartupLine`; `src/swarm/step-commit.ts` calls `idempotencyKeyFor` and `newDispatchReceipt`; `src/swarm/reservation.ts` uses `CURRENT_WIRE_VERSION`.
- `src/swarm/lane.ts` exports `LaneWorkbooks`, `LaneRecord`, `LaneFileFs`, `workbookPaths`, `briefDigest`, `laneBriefWithGraphId`, `writeLaneFile`, `readLaneFile`, `liveLanes`, `findDuplicate`, `capRefusal`, `parseStatStartTicks`, `verifyLaneProcess`, `processIdentity`, `withLaneLock`, `STOP_HINT`, `START_TIME_TOLERANCE_MS`, `LANE_LOCK_BUSY`, and related types.
- `src/swarm/pool.ts` exports pool constants, `STAGE_SKILLS`, `resolveVendoredSkillsDir`, `listAvailableSkills`, `workbookFramePaths`, `hasWorkbookFrame`, `selectSkillForStage`, `createPool`, `drainPool`, `buildPoolTaskPrompt`, `createAdapterPoolRun`, `runPoolTaskAsync`, and `drainPoolAsync`. `src/swarm/drain-budget.ts`, `src/swarm/queue.ts`, and `src/swarm/reservation.ts` call `runPoolTaskAsync`; the first and last also call `listAvailableSkills`.
- `src/swarm/lease.ts` exports `DEFAULT_LEASE_MS`, `DEFAULT_LEASE_MAX_ATTEMPTS`, `claim`, `heartbeat`, `isExpired`, `sweepExpired`, and lease/sweep types.
- `src/swarm/queue.ts` exports `BackpressureRejected`, `createWorkStealingQueue`, and `drainPoolQueued`; `src/swarm/drain-budget.ts` exports `drainPoolWithinBudget` and `BudgetDrainResult`.
- `src/swarm/reservation.ts` exports reservation message builders, `validateReservationMessage`, `reservationIdFor`, `parseReservationId`, `createFallbackGraph`, `resolveFallbackRoute`, `createReservationLedger`, `assertHoldForDispatch`, `drainWithReservations`, `commitStepWithReservation`, `planResume`, `resumeHolds`, `ReservationRefusedError`, and related types. It calls `commitStep` and `lastCommittedSeq` from `src/swarm/step-commit.ts`.
- `src/swarm/step-commit.ts` exports `createStepStore`, `commitStep`, `advanceStep`, `lastCommittedSeq`, `resumeFrom`, `CommitRefusedError`, and step-store types.
- `src/swarm/omp-adapter.ts` exports `OmpAdapterCall`, `OmpAdapter`, `OmpAdapterRunner`, `OmpAdapterDeps`, `ADAPTER_DEFAULT_TIMEOUT_MS`, `ADAPTER_HARD_CEILING_MS`, `resolveTimeoutMs`, and `createOmpAdapter`. `src/swarm/pool.ts` consumes `OmpAdapter` through `createAdapterPoolRun`.

## Contracts

- `preflightClassify` in `src/swarm/classify.ts` never throws in the shown code: exit `0` maps to `sdlc`, exit `2` to `skip`, and timeout, spawn failure, `ENOENT`, import-error stderr, other exit codes, or no result map to `unknown` with fixed reason strings. It passes the text as the last argv element, uses `opts.swarmRoot` as `cwd`, defaults timeout to `5000`, copies the environment, and calls `dropJevKeys` on the copy.
- `validateWireVersion` in `src/swarm/contract.ts` accepts only `major.minor`; unknown majors and malformed strings return a typed refusal, and negotiation returns the lower of the offered minor and the highest supported minor for that major. `wireStartupLine` throws `WireVersionError` on refusal. `validateShape` returns every required field for non-record values, otherwise fields absent via `in`. `idempotencyKeyFor` throws on an empty unit id and otherwise returns hex SHA-256.
- `writeLaneFile` in `src/swarm/lane.ts` writes only the enumerated record keys via `writeFileAtomic` with mode `0o600`; `readLaneFile` returns `undefined` for missing, unparseable, or malformed records, including malformed `workbooks`. `briefDigest` normalizes by trim, whitespace collapse, and lowercase before SHA-256. `laneBriefWithGraphId` prefixes only ids matching `/^ut-[0-9a-z]+-[0-9a-f]{8}$/`.
- `verifyLaneProcess` in `src/swarm/lane.ts` returns `match`, `mismatch`, or `unknown`. On Linux it requires `autonomous_run.py` in `/proc/<​pid>/cmdline` and a process start within `10000` ms of `startedAt`; unreadable cmdline/stat/boot time or unparseable `startedAt` yields `unknown`, while a successful read that disagrees yields `mismatch`. Non-Linux delegates to `signalAlive` or a default `process.kill(pid, 0)` check.
- `withLaneLock` in `src/swarm/lane.ts` runs `fn` only after creating `<​stateDir>/swarm/.lane-lock` and exclusively creating its `owner` file; otherwise it returns `{ held: false, reason }`. A live owner is not taken over. Recovery requires a dead owner, a changed identity token for a live pid, or an ownerless directory older than the configured threshold, re-checked under `<​lock>.takeover`; release removes the directory only when the owner still names the current pid and identity.
- `createPool`, `drainPool`, `runPoolTaskAsync`, and `drainPoolAsync` in `src/swarm/pool.ts` clamp size to the configured bounds intersected with `1..8`, default attempts to `2`, and return `verification-failed` with zero attempts when `selectSkillForStage` finds no listed on-disk skill or no workbook frame; an absent worker returns `blocked`. `selectSkillForStage` returns the first stage skill present in `available`, else `null`.
- `drainPoolWithinBudget` in `src/swarm/drain-budget.ts` throws `RangeError` for a non-finite or negative budget, checks elapsed time before each task, returns unstarted ids with `reason: "BUDGET_EXHAUSTED"`, and advances and checkpoints the cursor only after each completed task.
- `claim` and `heartbeat` in `src/swarm/lease.ts` throw for empty worker ids and non-positive or non-finite lease durations; `heartbeat` uses `Math.max` so neither field moves backwards. Expiry is strictly `leaseUntil <​ now`. `sweepExpired` only reaps `leased` tasks with a non-null expired lease, increments attempts for requeue, and degrades when the incremented attempts would exceed `maxAttempts`.
- `createWorkStealingQueue` in `src/swarm/queue.ts` clamps concurrency to `[1, min(workers, POOL_MAX_SIZE)]` and pending depth to at least `1`; `enqueue` rejects with `BackpressureRejected` at the bound. `drainPoolQueued` waits for a slot and re-enqueues on that rejection.
- `createReservationLedger` in `src/swarm/reservation.ts` throws `RangeError` for invalid capacity, weight, TTL, or fallback hop bounds; `hold` returns `admitted`, `rejected`, or `deferred` verdicts rather than throwing for capacity pressure, supersedes a live hold on re-hold, and increments the per-unit fencing token. `commit` throws `ReservationRefusedError` for malformed or unknown ids, expired holds, stale tokens, or non-held records, and returns the existing record for an already committed reservation. `release` and `expire` return terminal records unchanged but throw for unknown ids.
- `commitStep` in `src/swarm/step-commit.ts` throws `CommitRefusedError` for invalid ids/sequences, gaps, or a reused sequence with a different digest; replaying the same digest returns the existing entry and store. `createStepStore` validates digest, receipt unit/idempotency key, and contiguity from `1`. `advanceStep` throws when no entry exists.

## Connections

- `src/swarm/classify.ts` depends on `node:child_process` and `dropJevKeys` from `src/route-defaults.ts`; its default spawn is `execFile("python3", ...)`.
- `src/swarm/contract.ts` and `src/swarm/step-commit.ts` depend on `node:crypto`; `src/swarm/reservation.ts` also uses `node:crypto` for message ids.
- `src/swarm/lane.ts` depends on `node:child_process`, `node:crypto`, `node:fs`, `node:path`, `writeFileAtomic` from `src/claude/atomic.ts`, and `isRecord` from `src/shared.ts`.
- `src/swarm/pool.ts` depends on `node:fs`, `node:path`, and the `OmpAdapter` type from `src/swarm/omp-adapter.ts`; `src/swarm/omp-adapter.ts` depends on `node:fs`, `node:path`, `redactSecrets` from `src/redact.ts`, retry/sleep helpers from `src/resilience/retry.ts` and `src/resilience/sleep.ts`, `isAbortError` from `src/shared.ts`, `resolveVendoredSkillsDir` from `src/swarm/pool.ts`, and `wireStartupLine` from `src/swarm/contract.ts`.
- `src/swarm/drain-budget.ts` depends on cursor helpers from `src/workflow/cursor.ts` and the pool surface in `src/swarm/pool.ts`.

## Review notes

- Check `src/swarm/classify.ts` for verdict leakage: reasons must stay fixed or numeric-code-only, stderr must only feed the import-error regex, and the brief text must remain a single argv element.
- Check `src/swarm/lane.ts` for the `unknown` versus `mismatch` distinction, start-time parsing after the last `)` in `/proc/<​pid>/stat`, identity-token handling for recycled pids, and lock release only by the recorded owner.
- Check `src/swarm/pool.ts` and callers for fail-closed routing: a missing stage skill or workbook frame must not fall back to another skill, and blocked pools must not invoke `run`.
- Check `src/swarm/reservation.ts` for per-unit fencing after re-hold, capacity accounting that excludes the replaced live hold, expired-hold commit refusal without transition, and commit-before-dispatch ordering in `drainWithReservations` and `commitStepWithReservation`.
- Check `src/swarm/step-commit.ts` for canonical-JSON digest stability, receipt validation, and gapless per-unit sequences; check `src/swarm/drain-budget.ts` for monotonic cursor `journalSeq` across resumed drains.
- Check `src/swarm/omp-adapter.ts` for absolute-path containment under the skills dir, `SKILL.md` resolution, kickoff first-line validation, timeout clamping to `ADAPTER_HARD_CEILING_MS`, abort forwarding, and redacted, length-capped failure reasons.

<!-- openwiki:generated -->

## Used by

- `src/claude/atomic.ts`
- `src/host/claim.ts`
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
- `src/swarm/drain-budget.ts`
- `src/swarm/lane.ts`
- `src/swarm/lease.ts`
- `src/swarm/omp-adapter.ts`
- `src/swarm/pool.ts`
- `src/swarm/queue.ts`
- `src/swarm/reservation.ts`
- `src/swarm/step-commit.ts`
