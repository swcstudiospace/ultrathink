<!-- openwiki:v1 {"module":"src/workflow (2/4)","sourcesHash":"2ff131c26bcb764453593e0ba3bb28151e691aca4452b0c2c55a0a30a8f77e04","sourceSha":"404579d2ffbb52d4a976a88f947259bf93e193fc","sources":["src/workflow/loop-contract.ts","src/workflow/loop-drift.ts","src/workflow/phase-loop-log.ts","src/workflow/phase-loop-log.worker.ts","src/workflow/phase-loop-store.ts"]} -->
# src/workflow (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase persists phase-loop state durably, folds its append-only log, and publishes and checks the loop contract derived from the FSM.

## Interface

- `src/workflow/loop-contract.ts` exports `LoopContract`, `CorpusSummary`, `buildLoopContract()`, and `renderLoopContractReadme(contract, corpus)`. No caller is shown in the given source; internally `buildLoopContract()` calls `buildGuardCatalogue()`, `phaseStateTransitions()`, and `derivePhases()`.
- `src/workflow/loop-drift.ts` exports `ContractTransition`, `ObservedTransition`, `DriftAlarm`, `DriftReport`, and `checkLoopDrift(contract, observed)`. No caller is shown.
- `src/workflow/phase-loop-log.ts` exports `PhaseLoopStep`, `PhaseLoopLogEvent`, `PhaseLoopLogEntry`, `recordChange(from, to)`, `foldPhaseLoopLog(runtimeId, entries)`, and `recordStanding(entries, digest)`. `src/workflow/phase-loop-store.ts` calls all three functions.
- `src/workflow/phase-loop-store.ts` exports `CheckpointReason`, `Checkpoint`, `PhaseLoopRecord`, `LoadOutcome`, `PhaseLoopStore`, `PhaseLoopFs`, `migrateRecordToV2()`, `isV3()`, `migrateRecordToV3()`, `appendAuditLogToRecord()`, and `fileStore(stateDir, fs?)`. The returned store provides `load`, `save`, `digest`, `saveIfUnchanged`, `appendAuditLog`, and `rebuild`.
- `src/workflow/phase-loop-log.worker.ts` exports nothing; it parses argv, builds `fileStore(dir)`, and repeatedly calls `open(runtimeId, { id: \`q${n}\`, owner: "owner" }, store, {}, { at })`, writing accepted numbers to stdout.

## Contracts

- `buildLoopContract()` in `src/workflow/loop-contract.ts` throws if the phase walk has a destinationless `attempt(...)` cell, no `confirmShip` close, or a derived order other than five phases from four attempt names; if any transition destination is outside `PHASE_LIFECYCLES`; if `failed` or `cleaned-up` has outgoing transitions; or if the guard catalogue digest is not 64 lowercase hex characters. `digest` is the sha256 hex of `JSON.stringify(body)` over every other field.
- `checkLoopDrift()` in `src/workflow/loop-drift.ts` keys transitions as length-prefixed `from|event|to`, emits one `DriftAlarm` per observed step absent from the contract set with deduplicated `allowedEvents` for that `from`, and returns `withinContract: alarms.length === 0` and `stepsChecked: observed.length`. Empty contract or unknown `from` yields `allowedEvents: []`.
- `recordChange()` in `src/workflow/phase-loop-log.ts` emits `set` for changed scalars/objects, `grow` with `{drop, add}` only when an array matches after dropping at most `MAX_DROP` (1) head items and keeping a non-empty prefix, and `unset` for removed keys. `foldPhaseLoopLog()` throws `RunLogError` when the chart refuses a replayed move or when chart, record, and `event.to` lifecycles disagree; `adopt` entries replace the record and rebuild the chart. `recordStanding()` returns `unlogged`, `current`, `behind`, or `foreign` from the last entry's digest and `before` pointer.
- `src/workflow/phase-loop-store.ts` rejects records with keys outside `RECORD_KEYS`, unknown lifecycles, invalid nested entries, or inconsistent transition counters; `parseRecord()` also requires `runtimeId` match and defaults missing `humanItems` to `[]`. `migrateRecordToV2()` derives `transitionStats` and `transitionSeq` when absent and fills missing `refusalCodes` via `refusalCodeForMessage`; `migrateRecordToV3()` returns v3 records unchanged, otherwise derives `workbookRef` and defaults `preconditionOutcomes` to `{}`.
- `fileStore()` quarantines unparseable or wrong-shape records via `setAsideCorrupt`, returns a behind-log record from `foldedRecord()` when `recordStanding()` is `behind`, and maps `RunLogError` on load to `quarantined`. `save` and `appendAuditLog` throw after 50 failed lock attempts; `saveIfUnchanged` returns `false` on digest mismatch under the same guard. `commit()` appends the log entry before `writeRecord()` replaces the file via temp file, fsync, rename, and directory fsync.

## Connections

- `src/workflow/loop-contract.ts` depends on `node:crypto`, `buildGuardCatalogue` from `src/workflow/guard-catalogue.ts`, and `FSM_SCHEMA_VERSION`, `PHASE_LIFECYCLES`, `phaseStateTransitions` from `src/workflow/phase-loop.ts`.
- `src/workflow/phase-loop-log.ts` depends on `node:util`, `createPhaseLoopChart` from `src/continuum/kernel/phase-loop.machine.ts`, `LogEntry`/`RunLogError` from `src/continuum/run-log.ts`, and types from `src/workflow/phase-loop.ts` and `src/workflow/phase-loop-store.ts`.
- `src/workflow/phase-loop-store.ts` depends on `node:fs`, `node:path`, `node:crypto`, `withLockMutation`, `openRunLog`/`readRunLog`/`runLogPath`, `corruptCopies`/`fsyncDirectory`/`setAsideCorrupt`, `isDecisionProvenance`, audit-log and cursor validators, `refusalCodeForMessage`, and validators and types from `src/workflow/phase-loop.ts`.
- `src/workflow/loop-drift.ts` has no imports in the given source.

## Review notes

- Check that `ENVELOPE_FIELDS` and `POINTER_FIELDS` in `src/workflow/loop-contract.ts` still match the record shape used elsewhere, and that the hardcoded five-phase expectation in `derivePhases()` changes with the FSM.
- When `RECORD_KEYS` or nested validators in `src/workflow/phase-loop-store.ts` change, check `isTransitionConsistency()`, both migrations, and that new fields survive `recordChange()`/`applyChange` round-trips in `src/workflow/phase-loop-log.ts`.
- Check lock, CAS, and log-before-record ordering in `commit()` and `guarded()` together; changing one without the others affects concurrent writers exercised by `src/workflow/phase-loop-log.worker.ts`, which retries only errors whose message includes `could not be persisted`.
- Verify `checkLoopDrift()` key encoding and `allowedByFrom` deduplication stay aligned when event or state naming changes.

<!-- openwiki:generated -->

## Used by

- `hooks/uplift.ts`
- `policy/projection-fixtures/regenerate.ts`
- `scripts/check-loop-contract.ts`
- `scripts/gen-conformance-corpus.ts`
- `scripts/gen-guard-catalogue.ts`
- `scripts/gen-loop-contract.ts`
- `scripts/gen-program-closeout.ts`
- `scripts/generate-state.ts`
- `scripts/reconcile-filing.ts`
- `services/ultrathink/engine/record-evidence.ts`
- `src/claude/hook.ts`
- `src/completion-report.ts`
- `src/continuum/kernel/phase-loop.machine.ts`
- `src/host/chat-handoff.ts`
- `src/host/omp-phase.ts`
- `src/host/plan.ts`
- `src/pstack/dispatcher.ts`
- `src/pstack/envelope.ts`
- `src/pstack/templates.ts`
- `src/ship/cli.ts`

## Files

- `src/workflow/loop-contract.ts`
- `src/workflow/loop-drift.ts`
- `src/workflow/phase-loop-log.ts`
- `src/workflow/phase-loop-log.worker.ts`
- `src/workflow/phase-loop-store.ts`
