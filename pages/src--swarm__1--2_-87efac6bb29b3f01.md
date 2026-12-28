<!-- openwiki:v1 {"module":"src/swarm (1/2)","sourcesHash":"3f6ab4168a7df46a3fce194eb84a0a0f9ae2aeb0944c4f227f6cf91d4be83044","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/swarm/classify.ts","src/swarm/contract.ts","src/swarm/drain-budget.ts","src/swarm/lane.ts","src/swarm/lease.ts","src/swarm/omp-adapter.ts","src/swarm/pool.ts","src/swarm/queue.ts","src/swarm/reservation.ts","src/swarm/step-commit.ts"]} -->
# src/swarm (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides Swarm preflight classification, wire-contract validation, lane identity and locking, lease and reservation bookkeeping, and worker-pool dispatch plumbing.

## Interface

- `src/swarm/classify.ts` exports `ClassifyVerdict`, `ClassifyRun`, `ClassifySpawn`, `CLASSIFY_TIMEOUT_MS`, `buildClassifyArgv(text)`, and `preflightClassify(text, opts)`; `preflightClassify` internally calls `buildClassifyArgv` and an injectable spawn seam.
- `src/swarm/contract.ts` exports `WIRE_CONTRACT`, `SUPPORTED_WIRE_VERSIONS`, `CURRENT_WIRE_VERSION`, `validateWireVersion`, `wireStartupLine`, `idempotencyKeyFor`, `newDispatchReceipt`, `validateShape`, and related types; `src/swarm/omp-adapter.ts` calls `wireStartupLine`, `src/swarm/reservation.ts` uses `CURRENT_WIRE_VERSION`, and `src/swarm/step-commit.ts` uses `idempotencyKeyFor` and `newDispatchReceipt`.
- `src/swarm/drain-budget.ts` exports `drainPoolWithinBudget` and `BudgetDrainResult`; it calls `listAvailableSkills` and `runPoolTaskAsync` from `src/swarm/pool.ts`.
- `src/swarm/lane.ts` exports `LaneWorkbooks`, `LaneRecord`, `LaneFileFs`, `PidAlive`, `LaneVerdict`, `LaneLockResult`, `LaneLockDeps`, `STOP_HINT`, `START_TIME_TOLERANCE_MS`, `LANE_LOCK_BUSY`, `workbookPaths`, `briefDigest`, `laneBriefWithGraphId`, `writeLaneFile`, `readLaneFile`, `liveLanes`, `findDuplicate`, `capRefusal`, `parseStatStartTicks`, `verifyLaneProcess`, `processIdentity`, and `withLaneLock`.
- `src/swarm/lease.ts` exports `DEFAULT_LEASE_MS`, `DEFAULT_LEASE_MAX_ATTEMPTS`, `LeaseClock`, `LeaseOptions`, `Lease`, `SweepTask`, `SweepOptions`, `SweepResult`, `claim`, `heartbeat`, `isExpired`, and `sweepExpired`.
- `src/swarm/omp-adapter.ts` exports `OmpAdapterCall`, `OmpAdapter`, `OmpAdapterRunner`, `OmpAdapterDeps`, `ADAPTER_DEFAULT_TIMEOUT_MS`, `ADAPTER_HARD_CEILING_MS`, `resolveTimeoutMs`, and `createOmpAdapter`; result types in that file are not exported.
- `src/swarm/pool.ts` exports pool bounds and stage tables, `resolveVendoredSkillsDir`, `listAvailableSkills`, `workbookFramePaths`, `hasWorkbookFrame`, `selectSkillForStage`, `createPool`, `drainPool`, `drainPoolAsync`, `runPoolTaskAsync`, `createAdapterPoolRun`, `buildPoolTaskPrompt`, and pool task/worker/result types.
- `src/swarm/queue.ts` exports `BackpressureRejected`, `QueueOptions`, `WorkStealingQueue`, `createWorkStealingQueue`, and `drainPoolQueued`; both queue paths call `runPoolTaskAsync`.
- `src/swarm/reservation.ts` exports reservation message builders, `validateReservationMessage`, `reservationIdFor`, `parseReservationId`, fallback graph helpers, `createReservationLedger`, `assertHoldForDispatch`, `drainWithReservations`, `commitStepWithReservation`, `planResume`, `resumeHolds`, `ReservationRefusedError`, and reservation types/constants.
- `src/swarm/step-commit.ts` exports `StepCommitInput`, `StepCommitEntry`, `StepStore`, `CommitRefusedError`, `StepCommitResult`, `StepAdvanceInput`, `StepResume`, `createStepStore`, `commitStep`, `advanceStep`, `lastCommittedSeq`, and `resumeFrom`.

## Contracts

- `src/swarm/classify.ts`: `preflightClassify` catches spawn exceptions and returns `unknown`; exit `0` maps to `sdlc`, exit `2` to `skip`, timeout/`ENOENT`/other spawn errors and other exit codes map to `unknown` with fixed reason strings; stderr is only tested against `ModuleNotFoundError|ImportError` and is not copied into the verdict; the brief text is passed as the last argv element to `python3 -c`; the child environment is copied then passed through `dropJevKeys`; default timeout is `CLASSIFY_TIMEOUT_MS`.
- `src/swarm/contract.ts`: `validateWireVersion` accepts only `major.minor` digit strings, requires a supported major, and negotiates to `min(offeredMinor, maxSupportedMinorForMajor)`; malformed or unknown-major input returns a refusal object; `resolveStartupWireVersion` is not exported and throws `WireVersionError` on refusal; `newDispatchReceipt` throws on failed validation; `idempotencyKeyFor` throws on empty `unitId` and otherwise returns SHA-256 hex; `validateShape` returns all required fields for non-objects and otherwise fields not present with `in`.
- `src/swarm/drain-budget.ts`: non-finite or negative `budgetMs` throws `RangeError`; elapsed time uses a first-reading anchor with backwards readings clamped upward; the budget is checked before each task; on exhaustion it returns completed results plus remaining task ids from the current index, the current cursor, and reason `BUDGET_EXHAUSTED`; after each task it advances the cursor and appends a checkpoint, then rewrites `journalSeq` as `baseJournalSeq + journal.length`.
- `src/swarm/lane.ts`: `readLaneFile` returns `undefined` for missing, unparseable, non-record, or field-invalid records, including non-positive-integer `pid` and malformed `workbooks`; `briefDigest` trims, collapses whitespace, lowercases, then SHA-256 hashes; `laneBriefWithGraphId` only prefixes when the id matches `/^ut-[0-9a-z]+-[0-9a-f]{8}$/`; `verifyLaneProcess` on Linux returns `unknown` for unreadable cmdline/stat/boot time or unparseable `startedAt`, `mismatch` when cmdline lacks `autonomous_run.py` or start differs by more than `START_TIME_TOLERANCE_MS`, otherwise `match`; non-Linux delegates to `signalAlive`; `withLaneLock` runs `fn` only after directory creation and exclusive owner-file creation, returns `{held:false}` on busy timeout or lock errors, recovers only dead-owner, recycled-owner, or ownerless-stale cases as coded, and removes the lock on release only when the owner pid and identity still match.
- `src/swarm/lease.ts`: `claim` throws `TypeError` for blank `workerId`; lease durations must be positive finite or `RangeError`; `heartbeat` uses `Math.max` for both `heartbeatAt` and `leaseUntil`; `isExpired` is strict `leaseUntil <​ now`; `sweepExpired` only transitions `leased` tasks with a non-null expired lease, increments attempts for requeue, and degrades when incremented attempts exceed `maxAttempts`, returning the original `attempts` value on the degraded copy.
- `src/swarm/omp-adapter.ts`: `createOmpAdapter` calls `wireStartupLine(deps.wireVersion)` during construction; `invoke` returns `{ok:false}` for validation failure or pre-aborted signal instead of throwing from those checks; validation requires an absolute `skillPath` inside the resolved skills dir, an existing `SKILL.md`, a non-empty prompt, and a first line matching the kickoff regex; `resolveTimeoutMs` floors positive finite explicit values, else parses `SWARM_AUTONOMOUS_RUN_CAP_S` seconds, else uses the default, always clamped to `ADAPTER_HARD_CEILING_MS`; failures are converted with redaction and a 300-character cap.
- `src/swarm/pool.ts`: `createPool` returns `blocked` rather than throwing for missing skills dir, empty skill list, or a rotated stage with no selected skill; size is clamped using pool bounds `1` and `8`; `selectSkillForStage` returns `null` when the frame files are missing or no stage skill is available; drains return `verification-failed` with `attempts: 0` and `workerId: -1` when selection fails, `blocked` when no worker exists, `running` on first successful `run`, and `degraded` after `maxAttempts`.
- `src/swarm/queue.ts`: `enqueue` rejects with `BackpressureRejected` when pending length reaches `maxDepth` without enqueueing; concurrency is clamped to at least `1` and at most `min(workers, POOL_MAX_SIZE)`; `drain` returns settled results filtered in sequence order; `drainPoolQueued` catches only `BackpressureRejected`, waits for a slot, and re-enqueues once.
- `src/swarm/reservation.ts`: ledger capacity must be a positive integer; hold weight and TTL are validated; re-hold supersedes the current active hold and increments the per-unit fencing token; projected capacity over the bound returns `rejected` or `deferred` when a fallback route resolves; `commit` throws `ReservationRefusedError` for malformed/unknown ids, expired held records, token mismatch, or token below the unit's last token, returns the existing record for already-committed records, and throws for other non-held statuses; `release` and `expire` throw for unknown ids and return terminal records unchanged; message builders freeze returned objects and validate non-empty fields and numeric bounds as coded.
- `src/swarm/step-commit.ts`: digests are SHA-256 over canonical JSON with recursively sorted keys and omitted `undefined` members; `createStepStore` validates digest, receipt unit/idempotency key, and contiguous per-unit sequences from `1`; `commitStep` returns the stored entry for same-digest replay, throws `CommitRefusedError` for different-payload replay, invalid input, or sequence gaps; `advanceStep` throws when no entry exists; `resumeFrom` returns `nextSeq = lastCommittedSeq + 1`.

## Connections

- Node built-ins used across the module include `node:child_process`, `node:crypto`, `node:fs`, `node:path`, and `node:url`.
- `src/swarm/classify.ts` depends on `dropJevKeys` from `src/route-defaults.ts` and spawns `python3` with `cwd` set to the supplied Swarm root.
- `src/swarm/lane.ts` depends on `writeFileAtomic` from `src/claude/atomic.ts`, `isRecord` from `src/shared.ts`, `/proc` files on Linux, and `ps` through `spawnSync` on non-Linux identity reads.
- `src/swarm/drain-budget.ts` depends on cursor helpers and types from `src/workflow/cursor.ts` and on `src/swarm/pool.ts`.
- `src/swarm/omp-adapter.ts` depends on `redactSecrets` from `src/redact.ts`, retry/sleep helpers from `src/resilience/retry.ts` and `src/resilience/sleep.ts`, `isAbortError` from `src/shared.ts`, `resolveVendoredSkillsDir` from `src/swarm/pool.ts`, and `wireStartupLine` from `src/swarm/contract.ts`.
- `src/swarm/reservation.ts` depends on `src/swarm/contract.ts`, `src/swarm/pool.ts`, and `src/swarm/step-commit.ts`.
- `src/swarm/pool.ts` reads the filesystem under an explicit or vendored `adapters/pstack/skills` tree and checks `poteto-mode/SKILL.md` and `poteto-mode/worker.md`.

## Review notes

- Check argv construction, timeout handling, exit-code mapping, stderr handling, and environment filtering together in `src/swarm/classify.ts`; changes there affect which texts reach spawn.
- Check version parsing and negotiation in `src/swarm/contract.ts` against receipt creation and adapter construction, because refusal timing is at construction/startup paths shown in the sources.
- Check cursor sequence rewriting in `src/swarm/drain-budget.ts` when changing checkpoint order or budget checks; the journal and resume cursor are updated in the same loop body.
- Check tri-state returns in `src/swarm/lane.ts` (`match`/`mismatch`/`unknown`) and lock recovery predicates before changing pid, start-time, owner-file, or takeover logic.
- Check attempt accounting in `src/swarm/lease.ts` and `src/swarm/reservation.ts` separately; their degraded/requeue and commit/release transitions use different fields and throw/return conventions.
- Check fail-closed branches in `src/swarm/pool.ts` and `src/swarm/queue.ts`: missing frame, missing stage skill, absent worker, backpressure, and retry exhaustion each produce distinct statuses or rejections.
- Check canonicalization, digest, receipt, and sequence validation together in `src/swarm/step-commit.ts`; replay, gap, and advance behaviour all depend on the same entry lookup.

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
