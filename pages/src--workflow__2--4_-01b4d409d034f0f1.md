<!-- openwiki:v1 {"module":"src/workflow (2/4)","sourcesHash":"0a57d6daae4b2bf845ed16b74572d5e14f1fdd982c4f6f9be4aa5ee55923983a","sourceSha":"dd29c1dba2cfc8603705f219f6fbd6bda893da2a","sources":["src/workflow/phase-loop-store.ts"]} -->
# src/workflow (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module persists one phase-loop record per runtime id to disk, with schema migration, validation, quarantine of corrupt data, and an append-only change log.

## Interface

`src/workflow/phase-loop-store.ts` exports `CheckpointReason` and `Checkpoint` for pause/kill markers, `PhaseLoopRecord` for the stored shape, and `LoadOutcome` as `found`/`absent`/`quarantined`. It exports pure migrations `migrateRecordToV2`, `isV3`, and `migrateRecordToV3`, plus `appendAuditLogToRecord` for an append-only extension of a record's `auditLog`. The main entry is `fileStore(stateDir, fs?)`, which returns the `PhaseLoopStore` interface: `load`, `save`, optional `digest`, optional `saveIfUnchanged` (digest-compare-and-swap with an optional `PhaseLoopStep`), optional `appendAuditLog`, and optional `rebuild`. `PhaseLoopFs` exposes only `renameSync`, used to move corrupt records aside. No external call sites are shown in this source; internally, `fileStore`'s methods call the migrations, `appendAuditLogToRecord`, and the private `commit`/`guarded` helpers.

## Contracts

`load` returns the v3-migrated record in memory and leaves the file untouched until the next save; `migrateRecordToV2` derives `transitionStats`/`transitionSeq` only when absent, normalises missing `refusalCodes` via `refusalCodeForMessage`, and clones ring entries, while `migrateRecordToV3` returns a v3 record as-is and otherwise derives `workbookRef` from the last `attemptHistory` digest and defaults `preconditionOutcomes` to `{}`. Validation in `isPhaseLoopRecord` rejects unknown top-level keys, requires `runtimeId` to match the requested id, restricts `schemaVersion` to absent/1/2/3, validates nested HTIL entries, audits, overrides (including all-or-none revocation), transitions, counters (`attempts === accepted + refused`, ring counts never exceeding cumulative stats, no `seq` above `transitionSeq`), and strict ISO timestamps; pre-111 records without `humanItems` read with `[]`. Unparseable or wrong-shape records are renamed aside by `setAsideCorrupt` and reported `quarantined`, and a missing record with an existing corrupt copy stays `quarantined`; a `RunLogError` from the log also yields `quarantined`, while other read errors throw. `commit` appends to the run log before replacing the record file when a step is given or a log exists, adopting an externally written record first when the log is not current. `writeRecord` writes a same-directory temp file with mode `0o600`, fsyncs, renames over the target, then fsyncs the directory (state dir mode `0o700`). Writes run under `withLockMutation` keyed on the record file, retrying 50 times at 5 ms; on exhaustion `save` and `appendAuditLog` throw, and `saveIfUnchanged` returns `false`. `appendAuditLog` throws on absent (via `readFileSync`) or corrupt records and on non-append-only results. Filenames are the hex of the UTF-8 runtime id plus `.json`.

## Connections

It depends on `node:crypto` and `node:fs`/`node:path`, `withLockMutation` from `src/claude/atomic.ts`, `openRunLog`/`readRunLog`/`RunLogError`/`runLogPath` from `src/continuum/run-log.ts`, `corruptCopies`/`fsyncDirectory`/`setAsideCorrupt` from `src/durable-file.ts`, `isDecisionProvenance` from `src/decisions/provenance.ts`, and within `src/workflow/`: `audit-log.ts`, `cursor.ts`, `gates.ts` (`refusalCodeForMessage`), `phase-loop-log.ts` (`foldPhaseLoopLog`, `recordChange`, `recordStanding`), and `phase-loop.ts` (types and `deriveLifecycle`, `isVisitedPhaseSequence`).

## Review notes

Check that any new record field is added to `RECORD_KEYS` and its validator together, since unknown keys quarantine existing records. Check migration changes preserve idempotence and do not overwrite present counters, `workbookRef`, or `preconditionOutcomes`. Check that `commit` still writes the log before the record and that `currentDigest` still prefers the log digest when the file is behind. Check lock changes for re-entrancy, since `guarded` callbacks must not call back into the store. Check that quarantine paths still distinguish `ENOENT` races from other errors, which must throw.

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

- `src/workflow/phase-loop-store.ts`
