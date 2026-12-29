<!-- openwiki:v1 {"module":"src/workflow (2/4)","sourcesHash":"8d51924218d94fe9bee285616066b2ee6dbf4cfbc750307fd1b5bb57303fb928","sourceSha":"02a586078d4cccb04055565ebcdb3df2c7740f80","sources":["src/workflow/phase-loop-store.ts"]} -->
# src/workflow (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides durable filesystem storage for phase-loop records, one JSON file per runtime id, with schema migrations and strict validation on read in `src/workflow/phase-loop-store.ts`.

## Interface

Exported types are `CheckpointReason` (`"pause" | "kill"`), `Checkpoint`, `PhaseLoopRecord` (a `PhaseLoopState` plus optional `checkpoint` and `auditLog`), `LoadOutcome` (`found` | `absent` | `quarantined` with `quarantinedAs`), `PhaseLoopStore`, and `PhaseLoopFs`.

Exported functions are `migrateRecordToV2(stored)`, which returns a schema-v2 copy, `isV3(record)`, which tests `schemaVersion === 3`, `migrateRecordToV3(stored)`, which returns a schema-v3 copy, `appendAuditLogToRecord(record, input)`, which returns a new record with one audit entry appended, and `fileStore(stateDir, fs?)`, which constructs a `PhaseLoopStore`.

`PhaseLoopStore` has `load(runtimeId)` and `save(runtimeId, record)`, plus optional `digest(runtimeId)`, `saveIfUnchanged(runtimeId, record, expectedDigest)`, and `appendAuditLog(runtimeId, input)`; the `fileStore` implementation provides all of them. No callers outside this file are shown in the given source; internally, `fileStore.load` and `fileStore.appendAuditLog` call `migrateRecordToV3`, and `appendAuditLog` calls `appendAuditLogToRecord`.

## Contracts

`load` reads the file named by hex-encoding the UTF-8 runtime id with a `.json` suffix under `stateDir`. A missing file returns the latest quarantined copy as `quarantined` if `corruptCopies` finds one, otherwise `absent`; any other read error is rethrown. Text that fails `JSON.parse`, fails `isPhaseLoopRecord`, or whose `runtimeId` differs from the requested id is passed to `setAsideCorrupt` and reported `quarantined`; if that rename fails with `ENOENT`, `load` falls back to `outcomeWithoutRecord`. A valid record is returned after `migrateRecordToV3`, and records without `humanItems` read as `humanItems: []`; `load` performs no write.

`isPhaseLoopRecord` rejects any top-level key outside `RECORD_KEYS` and requires a string `runtimeId`, a `phaseOrder` satisfying `isVisitedPhaseSequence`, and non-negative integer `executeStarts`, `shipStarts`, and `operatorConfirmations`. Optional fields are validated when present: `schemaVersion` must be 1, 2, or 3; `checkpoint.reason` must be `pause` or `kill` with a string `at`; `humanItems`, `audits`, `overrides`, `attemptHistory`, `auditLog`, and `cursorJournal` must be arrays whose entries pass their dedicated validators; `transitionStats` counts must satisfy `attempts === accepted + refused`; and `isTransitionConsistency` requires ring `seq` values not to exceed `transitionSeq`, `transitionStats.attempts` to equal `transitionSeq` when both are present, and ring accepted/refused counts not to exceed the cumulative stats. Override revocation is all-or-nothing: some but not all of `revokedAt`, `revokedBy`, and `revokeReason` present fails validation.

`migrateRecordToV2` clones each transition and its `refusals`, fills missing `refusalCodes` by mapping `refusalCodeForMessage` over `refusals`, derives `transitionStats` and `transitionSeq` from the ring only when absent, and stamps `schemaVersion: 2`. `migrateRecordToV3` returns a v3 record unchanged, otherwise applies the v2 migration, stamps 3, sets `workbookRef` from an existing value or the last `attemptHistory` entry's `workbookDigest` when present, and defaults `preconditionOutcomes` to `{}`.

`save` creates `stateDir` with mode `0o700`, then attempts `withLockMutation` up to 50 times with a 5 ms `Atomics.wait` between attempts, throwing `phase record for <​id> is locked; save not recorded` after exhausting them. `writeRecord` writes `JSON.stringify(record)` plus a newline to a `<​target>.<​pid>.<​random>.tmp` file opened `wx` with mode `0o600`, fsyncs it, renames it over the target, removes the temp file on error, and calls `fsyncDirectory(stateDir)`. `digest` returns the SHA-256 hex of the file read as UTF-8, or `undefined` on `ENOENT`, rethrowing other errors. `saveIfUnchanged` makes a single locked attempt: it returns `false` without writing when the current digest differs from `expectedDigest`, otherwise writes and returns `true`. `appendAuditLog` retries like `save`; inside the lock it reads and parses the record, throws `phase record for <​id> is corrupt; audit append refused` when parsing returns `undefined`, migrates to v3, appends, writes, and returns the last audit entry; `appendAuditLogToRecord` itself throws when `isAppendOnlyExtension` rejects the result.

## Connections

This file depends on `node:crypto` for `createHash` and `randomBytes`, on `node:fs` synchronous file operations, and on `node:path` `join`. It imports `withLockMutation` from `src/claude/atomic.ts`, `corruptCopies`, `fsyncDirectory`, and `setAsideCorrupt` from `src/durable-file.ts`, `isDecisionProvenance` and `DecisionProvenance` from `src/decisions/provenance.ts`, audit-log helpers and types from `src/workflow/audit-log.ts`, `isCursor` and `isCursorEntry` from `src/workflow/cursor.ts`, `refusalCodeForMessage` from `src/workflow/gates.ts`, and the phase-loop types plus `isVisitedPhaseSequence` from `src/workflow/phase-loop.ts`.

## Review notes

When `PhaseLoopState` gains a field, check that `RECORD_KEYS` and `isPhaseLoopRecord` are updated together, since an unlisted key quarantines every record carrying it. When migration logic changes, check that existing `transitionStats` and `transitionSeq` are preserved rather than recomputed from the bounded ring, and that migrating an already-migrated record yields the same result. When the write path changes, check that the temp-write, fsync, rename, and directory-fsync order is kept, and that callbacks passed to `withLockMutation` still call only `writeRecord`, `digestOfRecord`, and `parseRecord` rather than re-entering store methods. When validators change, check the sub-validators for HTIL entries, attempt deltas, transitions, and precondition outcomes, since each rejects unknown keys independently.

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
- `src/claude/hook.ts`
- `src/completion-report.ts`
- `src/host/chat-handoff.ts`
- `src/host/omp-phase.ts`
- `src/host/plan.ts`
- `src/pstack/dispatcher.ts`
- `src/pstack/envelope.ts`
- `src/pstack/templates.ts`
- `src/ship/cli.ts`
- `src/think/graph.ts`
- `src/track/create.ts`

## Files

- `src/workflow/phase-loop-store.ts`
