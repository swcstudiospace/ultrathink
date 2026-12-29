<!-- openwiki:v1 {"module":"src/workflow (2/4)","sourcesHash":"b8924033c061802dd5d83b718bc107597dc0eaaf950171f969e56769b3a5e62f","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/workflow/phase-loop-store.ts"]} -->
# src/workflow (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides durable, file-backed storage for one phase-loop record per runtime id in `src/workflow/phase-loop-store.ts`.

## Interface (exported names and what calls them)

- `CheckpointReason`, `Checkpoint`, and `PhaseLoopRecord` describe a stored `PhaseLoopState` with optional `checkpoint` and `auditLog`.
- `migrateRecordToV2(stored)` and `migrateRecordToV3(stored)` are pure migrations; `isV3(record)` tests `schemaVersion === 3`. `fileStore().load` and `appendAuditLog` call `migrateRecordToV3` internally; no external callers are shown.
- `LoadOutcome` is `found` with a record, `absent`, or `quarantined` with `quarantinedAs`.
- `PhaseLoopStore` defines `load`, `save`, and optional `digest`, `saveIfUnchanged`, and `appendAuditLog`.
- `appendAuditLogToRecord(record, input)` returns a new record with an extended audit log; `fileStore().appendAuditLog` calls it.
- `PhaseLoopFs` exposes only `renameSync`, used by `fileStore(stateDir, fs)` to move corrupt records aside.

## Contracts (invariants and failure behaviour the code enforces)

- Filenames are the hex encoding of the UTF-8 runtime id plus `.json`. Directories use mode `0o700`; record files use `0o600`.
- `save` writes a uniquely named temp file in the same directory, fsyncs it, renames it over the target, then fsyncs the directory. Errors propagate after best-effort temp-file removal.
- `load` returns a v3-migrated copy without rewriting the file. Unparseable JSON, failed validation, or a `runtimeId` mismatch moves the file to `<​record>.corrupt-<​timestamp>-<​random>` and returns `quarantined`; if the record is missing but quarantined copies exist, it returns the lexicographically latest copy, otherwise `absent`. Non-`ENOENT` read errors throw.
- Validation rejects unknown top-level keys and only accepts `schemaVersion` absent, `1`, `2`, or `3`. It checks counts as non-negative integers, phase order via `isVisitedPhaseSequence`, strict ISO timestamps for selected fields, HTIL entries, audits, overrides, transitions, attempt deltas, cursors, decision provenance, and audit-log entries. Override revocation fields must be all present or all absent. Transition counters must satisfy `attempts === accepted + refused`, ring entries must not exceed cumulative counters, and no ring `seq` may exceed `transitionSeq`.
- `migrateRecordToV2` derives missing `transitionStats`, `transitionSeq`, and per-entry `refusalCodes` from the transition ring and stamps version `2`. `migrateRecordToV3` then stamps version `3`, derives missing `workbookRef` from the last `attemptHistory` digest, and defaults `preconditionOutcomes` to `{}`.
- `digest` returns the SHA-256 hex of the file's exact UTF-8 bytes, or `undefined` on `ENOENT`. `saveIfUnchanged` checks that digest and writes under the same per-record lock, returning `false` on mismatch.
- `save` and `appendAuditLog` retry a held per-record lock up to 50 times with 5 ms waits, then throw. `appendAuditLog` explicitly throws when the stored record fails to parse. `appendAuditLogToRecord` checks the result with `isAppendOnlyExtension` and throws otherwise; `save` itself performs no such check.

## Connections (what it depends on)

- Node `node:crypto`, `node:fs`, and `node:path` for hashing, random temp/quarantine suffixes, synchronous file I/O, and paths.
- `../claude/atomic.ts` for `withLockMutation`; `../decisions/provenance.ts` for `isDecisionProvenance`.
- `./audit-log.ts`, `./cursor.ts`, `./gates.ts`, and `./phase-loop.ts` for audit entries, cursor validation, `refusalCodeForMessage`, shared types, and `isVisitedPhaseSequence`.

## Review notes (what to check when it changes)

- Check that any new record field is added to `RECORD_KEYS` and validated in `isPhaseLoopRecord`, or existing records carrying it will be quarantined.
- Check migrations against records with absent transitions, absent counters, counters exceeding the bounded ring, and existing `refusalCodes`, `workbookRef`, and `preconditionOutcomes`.
- Check that lock callbacks never call back into the store, that digest comparison uses exact file bytes, and that new write paths preserve the temp-write, fsync, rename, directory-fsync sequence.
- Check quarantine naming and sorting together: `load` after deletion depends on directory scans and the `.corrupt-` prefix.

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
