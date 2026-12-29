<!-- openwiki:v1 {"module":"src/workflow (2/4)","sourcesHash":"b90a036953d7b4ff46c42a5c66f143e24ad09dfa564e9f76acf28eb697d7dc0c","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/workflow/loop-contract.ts","src/workflow/phase-loop-store.ts"]} -->
# src/workflow (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part publishes the phase-loop FSM as a versioned contract artefact and persists phase-loop records durably per runtime.

## Interface

`src/workflow/loop-contract.ts` exports `LoopContract`, `CorpusSummary`, `buildLoopContract()`, and `renderLoopContractReadme(contract, corpus)`. `buildLoopContract` builds the contract from the live FSM; `renderLoopContractReadme` renders deterministic Markdown lines from a built contract and corpus counts. `EnvelopeFieldSpec`, `ContractPhase`, `ContractTransition`, `ENVELOPE_FIELDS`, `POINTER_FIELDS`, `derivePhases()`, and `attemptPhaseName()` are not exported.

`src/workflow/phase-loop-store.ts` exports `CheckpointReason`, `Checkpoint`, `PhaseLoopRecord`, `LoadOutcome`, `PhaseLoopStore`, `PhaseLoopFs`, `migrateRecordToV2()`, `isV3()`, `migrateRecordToV3()`, `appendAuditLogToRecord()`, and `fileStore(stateDir, fs?)`. `PhaseLoopStore` provides `load`, `save`, optional `digest`, optional `saveIfUnchanged`, and optional `appendAuditLog`. No callers of these exports are shown in the given source beyond the internal uses described below.

## Contracts

In `src/workflow/loop-contract.ts`, `derivePhases()` walks from `ready`, repeatedly picking the first unvisited `attempt(<​Phase>)` cell from `phaseStateTransitions(current)`, using its first destination as the next state. It throws if that destination is absent, if no `confirmShip` close exists from the final state or its first destination is absent, or if the result is not five phases with four visited attempt names. `buildLoopContract()` throws if any transition destination is outside `PHASE_LIFECYCLES`, if `failed` or `cleaned-up` has outgoing transitions, or if the guard catalogue digest does not match `/^[0-9a-f]{64}$/`. It copies `to` arrays, sets `recorded: true` on every transition, includes `requiresAnswerId` only when the cell value is exactly `true`, and computes `digest` as the SHA-256 hex of `JSON.stringify(body)` over all fields except `digest` itself.

In `src/workflow/phase-loop-store.ts`, `migrateRecordToV2()` clones ring entries, derives `refusalCodes` via `refusalCodeForMessage` only when absent, derives `transitionStats` and `transitionSeq` only when absent and transitions exist, and stamps `schemaVersion: 2`. `migrateRecordToV3()` returns a `schemaVersion === 3` record as the same object, otherwise applies the v2 migration, derives `workbookRef` from an existing value or the last `attemptHistory` entry's `workbookDigest`, defaults `preconditionOutcomes` to `{}`, and stamps `3`.

`isPhaseLoopRecord()` rejects records with keys outside `RECORD_KEYS` and validates field shapes, including strict ISO strings, HTIL entries, budget exits, audit records, override revocation as all-or-none, transition sources, graph pointers, and counter consistency (`attempts === accepted + refused`, ring `seq` not above `transitionSeq`, ring counts not above cumulative stats). `parseRecord()` returns `undefined` on JSON parse failure, shape failure, or `runtimeId` mismatch, and defaults missing `humanItems` to `[]`.

`fileStore().load()` returns `found` with a v3-migrated record, `absent` on `ENOENT` with no quarantined copy, or `quarantined` after renaming a bad record to `<​path>.corrupt-<​timestamp>-<​random>`; non-`ENOENT` read errors are rethrown, and an `ENOENT` during quarantine falls back to the latest quarantined copy. `save()` retries `withLockMutation` up to 50 times with a 5 ms `Atomics.wait` between attempts before throwing; `writeRecord()` writes a `wx` temp file at mode `0o600`, fsyncs it, renames it over the target, then fsyncs the directory (`0o700` on creation). `saveIfUnchanged()` performs one locked digest comparison and write, returning `false` on digest mismatch. `appendAuditLog()` throws on absent or corrupt records, applies the append-only check in `appendAuditLogToRecord()`, and returns the last appended entry.

## Connections

`src/workflow/loop-contract.ts` depends on `createHash` from `node:crypto`, `buildGuardCatalogue` from `src/workflow/guard-catalogue.ts`, and `PhaseLifecycle`, `PhaseStateTransition`, `FSM_SCHEMA_VERSION`, `PHASE_LIFECYCLES`, and `phaseStateTransitions` from `src/workflow/phase-loop.ts`.

`src/workflow/phase-loop-store.ts` depends on `node:crypto`, `node:fs`, and `node:path`; on `withLockMutation` from `src/claude/atomic.ts`; on `isDecisionProvenance` and `DecisionProvenance` from `src/decisions/provenance.ts`; and within `src/workflow/` on `audit-log.ts`, `cursor.ts`, `gates.ts` (`refusalCodeForMessage`), and `phase-loop.ts` (types plus `isVisitedPhaseSequence`).

## Review notes

Check any FSM matrix change against the hardcoded five-phase/four-attempt expectation and `confirmShip` close in `derivePhases()`, and against the terminal-state and known-lifecycle checks in `buildLoopContract()`. Check any new record field against `RECORD_KEYS` and its validator, or loads will quarantine existing files. Check new transition-record fields against both `ENVELOPE_FIELDS`/`POINTER_FIELDS` and `isTransition()`/`isGraphStatePtr()`. Preserve migration idempotence and the absent-only derivation of counters, `refusalCodes`, `workbookRef`, and `preconditionOutcomes`. Preserve the lock retry, temp-file, fsync, quarantine-naming, and latest-copy behaviours when touching `fileStore()`, and confirm `digest`/`saveIfUnchanged` still hash the file's exact UTF-8 bytes.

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
- `src/swarm/drain-budget.ts`
- `src/think/graph.ts`

## Files

- `src/workflow/loop-contract.ts`
- `src/workflow/phase-loop-store.ts`
