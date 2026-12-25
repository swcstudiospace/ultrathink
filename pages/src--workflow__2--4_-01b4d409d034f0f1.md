<!-- openwiki:v1 {"module":"src/workflow (2/4)","sourcesHash":"b8924033c061802dd5d83b718bc107597dc0eaaf950171f969e56769b3a5e62f","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["src/workflow/phase-loop-store.ts"]} -->
# src/workflow (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `src/workflow/phase-loop-store.ts` provides durable, single-file-per-runtime storage, validation, quarantine, and schema migration for phase-loop records.

## Interface

Exported types in `src/workflow/phase-loop-store.ts` are `CheckpointReason` (`"pause" | "kill"`), `Checkpoint`, `PhaseLoopRecord`, `LoadOutcome`, `PhaseLoopStore`, and `PhaseLoopFs`. Exported functions are `migrateRecordToV2`, `isV3`, `migrateRecordToV3`, `appendAuditLogToRecord`, and `fileStore`.

`PhaseLoopStore` exposes `load(runtimeId)` returning `found`/`absent`/`quarantined`, `save(runtimeId, record)`, and optional `digest`, `saveIfUnchanged`, and `appendAuditLog`. `fileStore(stateDir, fs?)` implements all of them, defaulting `fs` to `{ renameSync }` from `node:fs`.

Within the provided source, `fileStore.load` calls `migrateRecordToV3`; `fileStore.appendAuditLog` calls `migrateRecordToV3` then `appendAuditLogToRecord`; `appendAuditLogToRecord` calls `appendAuditEntry` and `isAppendOnlyExtension` from `./audit-log.ts`. No external callers are shown.

## Contracts

`recordName` hex-encodes the UTF-8 `runtimeId` and appends `.json`, so the filename is derived injectively from the id.

`parseRecord` returns `undefined` on JSON parse failure, on `isPhaseLoopRecord` failure, or when `value.runtimeId !== runtimeId`; a missing `humanItems` is normalized to `[]`. `isPhaseLoopRecord` rejects any top-level key outside `RECORD_KEYS`, requires `phaseOrder` to satisfy `isVisitedPhaseSequence`, non-negative integer counts for `executeStarts`/`shipStarts`/`operatorConfirmations`, and `schemaVersion` absent or `1`/`2`/`3`. Nested validators enforce, among other checks: `Checkpoint.reason` is `pause`/`kill` with string `at`; HTIL entries use only `HTIL_KEYS`, states `open`/`done`/`deferred`, strict-ISO timestamps via `STRICT_ISO_RE` plus `Date.parse`, and `isBudgetExit` requiring a positive limit for `extension` or a non-blank `decisionId` for `scope-cut`; overrides require all three revocation fields or none; transitions require `from`/`to` in `LIFECYCLES`, `source` in `omp`/`ship`/`direct` when present, and valid `graphPtr` via `isGraphStatePtr`; `transitionStats` requires `attempts === accepted + refused`; `isTransitionConsistency` requires each `seq <​= transitionSeq`, `transitionStats.attempts === transitionSeq` when both present, and ring counts not exceeding cumulative stats; `preconditionOutcomes` values have only `ok`/`reason` keys; `auditLog` entries pass `isAuditLogEntry` and `isValidAuditLog`.

`migrateRecordToV2` clones ring entries, fills missing `refusalCodes` by mapping `refusals` through `refusalCodeForMessage`, derives `transitionStats` and `transitionSeq` (`max(maxSeq, transitions.length)`) only when absent, and stamps `schemaVersion: 2` without mutating the input. `migrateRecordToV3` returns a v3 record unchanged, otherwise runs the v2 migration, stamps `3`, sets `workbookRef` from the last `attemptHistory` entry's `workbookDigest` when absent, and defaults `preconditionOutcomes` to `{}`.

`fileStore.load` returns the migrated record without writing the file. On `ENOENT` it returns the latest `.corrupt-` copy as `quarantined` or `absent` via `quarantinedCopies`; any other read error is rethrown. On parse failure it renames the file to `<​path>.corrupt-<​timestamp>-<​random hex>` via the injected `fs.renameSync`; an `ENOENT` from that rename falls back to `outcomeWithoutRecord`, other errors are rethrown.

`save` creates `stateDir` with mode `0o700`, then attempts `withLockMutation(target, ...)` up to 50 times with 5 ms `Atomics.wait` between attempts, throwing `phase record for ${runtimeId} is locked; save not recorded` after exhaustion. `writeRecord` writes `<​target>.<​pid>.<​random>.tmp` with `openSync(..., "wx", 0o600)`, fsyncs the file, renames over the target, removes the temp file on error, and fsyncs the directory. `saveIfUnchanged` performs the digest check and write inside one `withLockMutation` call and returns `false` on digest mismatch. `digest` returns the SHA-256 hex of the file's UTF-8 contents, `undefined` on `ENOENT`, and rethrows other errors. `appendAuditLog` reads, migrates, appends, and writes inside the lock, throwing `phase record for ${runtimeId} is corrupt; audit append refused` when parsing fails, and the locked error after 50 attempts. `appendAuditLogToRecord` throws `` audit log for ${record.runtimeId} is not append-only `` when `isAppendOnlyExtension` fails and returns a new record without mutating the input.

## Connections

`src/workflow/phase-loop-store.ts` imports `createHash`/`randomBytes` from `node:crypto`; `closeSync`, `fsyncSync`, `mkdirSync`, `openSync`, `readdirSync`, `readFileSync`, `renameSync`, `rmSync`, `writeFileSync` from `node:fs`; `basename`, `dirname`, `join` from `node:path`; `withLockMutation` from `../claude/atomic.ts`; `isDecisionProvenance` and `DecisionProvenance` from `../decisions/provenance.ts`; audit helpers from `./audit-log.ts`; `isCursor`/`isCursorEntry` from `./cursor.ts`; `refusalCodeForMessage` from `./gates.ts`; and types plus `isVisitedPhaseSequence` from `./phase-loop.ts`.

## Review notes

When adding a record field, check that `RECORD_KEYS`, the `StoredRecord`/`PhaseLoopRecord` types, `isPhaseLoopRecord`, and both migrations stay in agreement, since an unlisted key causes quarantine on load. When changing validators, check nested key allowlists (`HTIL_KEYS`, `AUDIT_KEYS`, `BUDGET_EXIT_KEYS`), the strict-ISO rule, and `isTransitionConsistency`, since loosening any of them changes which on-disk records load versus quarantine. When changing migrations, verify idempotency for v1, v2, and v3 inputs and that cumulative counters exceeding the ring survive. When changing `save`, `saveIfUnchanged`, or `appendAuditLog`, verify the per-record `withLockMutation` keying, the 50-attempt retry, temp-file cleanup, file/directory fsync ordering, and that no callback re-enters the store.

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
- `src/host/view.ts`
- `src/pstack/dispatcher.ts`
- `src/pstack/envelope.ts`
- `src/pstack/templates.ts`
- `src/ship/cli.ts`
- `src/swarm/drain-budget.ts`

## Files

- `src/workflow/phase-loop-store.ts`
