<!-- openwiki:v1 {"module":"src/workflow (1/4)","sourcesHash":"3e1af67cf81c425df9883a5cc97a584aeeb187c303615c284dfeef03a107af66","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/workflow/audit-log.ts","src/workflow/budgets.ts","src/workflow/conformance-corpus.ts","src/workflow/continuum-adapter.ts","src/workflow/continuum-publish.py","src/workflow/continuum/index.ts","src/workflow/continuum/phase-state.machine.ts","src/workflow/correlation.ts","src/workflow/cursor.ts","src/workflow/fsm-strict.ts","src/workflow/gates.ts","src/workflow/guard-catalogue.ts","src/workflow/guarded-write.race-worker.ts","src/workflow/guarded-write.ts","src/workflow/harness-status.ts"]} -->
# src/workflow (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the phase-loop workflow support layer: append-only audit and cursor journals, budget and gate checks, FSM conformance artefacts, correlation ids, guarded planning-file writes, and optional mirroring to the continuum ledger.

## Interface

- `src/workflow/audit-log.ts` exports `AuditLogEntry`, `AuditLogInput`, `AuditLogContext`, `nextAuditSeq`, `createAuditLog`, `appendAuditEntry`, `auditInputFromGateOutcome`, `auditInputFromAuditRecord`, `isAuditLogEntry`, `isValidAuditLog`, and `isAppendOnlyExtension`; no caller is shown in the given sources.
- `src/workflow/budgets.ts` exports `budgetHtilId`, `NodeBudget`, `DEFAULT_LOOP_BUDGET`, `BudgetLedger`, and `createBudgetLedger`, whose ledger provides `recordSpend`, `getSpend`, `getBudget`, `recordFallback`, `listFallbacks`, `summarizeNode`, `extendBudget`, and `listBudgetEvents`.
- `src/workflow/conformance-corpus.ts` exports `ConformanceCorpus` and `buildConformanceCorpus`; `src/workflow/guard-catalogue.ts` exports `GuardCatalogue`, `buildGuardCatalogue`, and `guardCatalogueNames`, the latter calling `buildGuardCatalogue` internally.
- `src/workflow/continuum-adapter.ts` exports `MirrorResult`, `continuumEnabled`, `deriveGraphId`, `deriveNodeId`, `receiptIdFor`, `mirrorEvent`, and `mirrorRecordDiff`; `mirrorRecordDiff` calls `mirrorEvent` and its internal `mirrorLand`. `src/workflow/continuum-publish.py` is a CLI taking `<​subject> <​json-file>`. `src/workflow/continuum/index.ts` re-exports `phaseStateMachine` and `PHASE_MACHINE_VERSION` from `src/workflow/continuum/phase-state.machine.ts` and adds `KERNEL_VERSION`; the machine file also exports `PhaseTransitionRecord`, `PhaseContext`, and `PhaseEvent`.
- `src/workflow/correlation.ts` exports `ParsedCorrelationId`, `mintCorrelationId`, `isCorrelationId`, and `parseCorrelationId`.
- `src/workflow/cursor.ts` exports `MAIN_BRANCH_ID`, `Cursor`, `CursorCheckpointEntry`, `CursorBranchEntry`, `CursorEntry`, `CursorJournal`, `CursorErrorCode`, `CursorError`, `initialCursor`, `advanceCursor`, `createCursorJournal`, `appendEntry`, `appendCheckpoint`, `BranchOpened`, `openBranch`, `ResumeReport`, `resumeCheck`, `isCursor`, and `isCursorEntry`.
- `src/workflow/fsm-strict.ts` exports `FsmState`, `FsmEvent`, `FSM_STATES`, `FSM_EVENTS`, `FSM_TRANSITION_TABLE`, `FsmErrorKind`, `FsmError`, `nextEvents`, `isTerminal`, `InvalidTransitionError`, `StrictGateOptions`, `assertTransition`, and `gateTransition`.
- `src/workflow/gates.ts` exports `PROVE_IT_WORKS`, `SEQUENCE_VERIFIABLE_UNITS`, `TEST_BEHAVIOUR_NOT_IMPLEMENTATION`, `RefusalCode`, `CodedRefusal`, `refusalCodeForMessage`, `ShipEvidenceCheck`, `shipEvidenceRefusals`, `AttemptGateCheck`, `executeVerifyCommandRefusals`, and `verifyTestCitationRefusals`.
- `src/workflow/guarded-write.ts` exports `ABSENT`, `ConcurrentWriteError`, `LockHeldError`, `hashContent`, `readGuarded`, `PlanningFileName`, `planningFilePath`, `writePlanningFile`, `updatePlanningFile`, `WriteGuardedOptions`, `writeGuarded`, and `withGuardedLock`; `src/workflow/guarded-write.race-worker.ts` is a child-process driver that calls `readGuarded` and `writeGuarded`.
- `src/workflow/harness-status.ts` exports `ORCHESTRATION_ORDER`, `OrchestrationState`, `TerminalOrchestrationState`, `isTerminalOrchestrationState`, `formatPhaseStatusPlain`, `HtilHitlPayload`, `htilHITLPayload`, `orchestrationSummary`, `ReadinessHead`, `ReadinessResult`, `verifyReadiness`, `HtilQueueItem`, `htilQueue`, `SteeringProposal`, `proposeSteering`, `PlanRepairSteering`, `PlanRepairHistoryEntry`, `PlanRepairResult`, and `repairPlan`; `repairPlan` calls `proposeSteering` internally.

## Contracts

`src/workflow/audit-log.ts` derives `seq` as last entry plus one or `1`, copies and `Object.freeze`s entries and returned arrays, redacts `reason` via `redactSecrets` on append and in both builders, and validates strictly increasing `seq` steps of one in `isValidAuditLog`; `isAppendOnlyExtension` also requires entry-for-entry prefix equality. `src/workflow/budgets.ts` accumulates spend per `(runtimeId, nodeId)`, computes ratio as the maximum of token and cost ratios (non-positive limit gives `Infinity` when used, else `0`), returns `warn80`/`block100` only on first crossing at `0.8`/`1.0` per budget version, records events for crossings, fallbacks, and extensions, and resets warn/block latches in `extendBudget` only when `tokenLimit` or `costLimitUsd` changes.

`src/workflow/conformance-corpus.ts` builds scenario, per-cell legal, cross-product illegal, and discipline walks, rejects duplicate walk ids with a thrown `Error`, replays every walk through `replayPhaseLifecycle` and throws on mismatch, and sets `digest` to sha256 of the JSON body excluding `digest`. `src/workflow/guard-catalogue.ts` throws when spec guard names or input sources differ from `PRECONDITION_REGISTRY`, when a refusal probe does not produce exactly `probeReason`, or when a pass probe is refused.

`src/workflow/continuum-adapter.ts` returns `[]` from `mirrorRecordDiff` and a refused `MirrorResult` from `mirrorEvent` when `continuumEnabled()` is false; inside its `try`, infrastructure errors are caught, logged with `console.warn`, and returned as `refused: true`. For `LAND` it checks `[link removed]` against `continuum_receipts` before creating/restoring the actor, treats unchanged history length as refusal, inserts the transition row, persists the snapshot, then publishes. `src/workflow/continuum/phase-state.machine.ts` allows `ACTIVATE` only from `proposed`, `LAND` only from `active` with non-empty `evidenceRef`, gate events only from `active`/`gated` as tabled, `RESUME`/`REPROPOSE` only from `held`, and no events from `landed`; `RESUME` targets `gated` when `holdOrigin` is `gated`, else `active`.

`src/workflow/correlation.ts` mints `corr_<​9 base36>_<​4 base36>` and throws `RangeError` for non-finite or negative `nowMs`; `parseCorrelationId` returns `null` for anything failing the regex. `src/workflow/cursor.ts` throws `CursorError` with codes `CURSOR_MOVED_BACKWARDS`, `CURSOR_SEQ_CONFLICT`, `CURSOR_BRANCH_UNKNOWN`, or `CURSOR_DELTA_INVALID` for backward steps, sequence conflicts, non-checkpoint branch points, and blank delta ids; `resumeCheck` never throws for gaps or duplicates, instead returning `ok: false` and `repairCandidate: true`. `src/workflow/fsm-strict.ts` throws `PhaseLoopCorruptError` for unknown state or missing/non-string event in both modes, throws `InvalidTransitionError` for illegal transitions by default, and with `strict: false` returns a `GateOutcome` refusal with code `GATE_REFUSED`.

`src/workflow/gates.ts` returns empty arrays for passes and for out-of-scope phases; absent and blank inputs produce distinct `MISSING_*` versus `BLANK_*` codes unless the corresponding `allowAbsent*` flag is `true`, and `shipEvidenceRefusals` is silent when no audit is presented, ids mismatch, or no stored audit resolves. `src/workflow/guarded-write.ts` re-reads under `<​path>.lock` and throws `ConcurrentWriteError` without writing on hash mismatch, throws `LockHeldError` after the wait budget, writes via unique temp file plus `fsync` and rename, and breaks a lock only for a dead pid or an mtime older than 60s, never for a non-pid body. `src/workflow/harness-status.ts` caps rendered status at 8000 chars, summaries and notes at 200 chars, and lists at 20 items; `verifyReadiness` and `proposeSteering` return coded results rather than throwing, with any non-next or terminal steering intent mapping to `FAILED`.

## Connections

`src/workflow/audit-log.ts` depends on `redactSecrets` from `src/redact.ts` and types from `src/workflow/phase-loop.ts`. `src/workflow/conformance-corpus.ts` and `src/workflow/guard-catalogue.ts` use `node:crypto` and `src/workflow/phase-loop.ts`; the latter also uses `src/workflow/preconditions.ts`. `src/workflow/fsm-strict.ts` and `src/workflow/harness-status.ts` import from `src/workflow/phase-loop.ts`. `src/workflow/continuum-adapter.ts` uses `node:child_process`, `node:fs`, `node:os`, `node:path`, `node:url`, `node:module`, types from `src/workflow/phase-loop.ts`, a dynamically required `./continuum/index.ts` and `xstate`, an external `bendsql` binary, and `src/workflow/continuum-publish.py`, which uses the Python `nats` package and `CONTINUUM_NATS_TOKEN_FILE`. `src/workflow/continuum/phase-state.machine.ts` depends on `xstate`. `src/workflow/budgets.ts` has no imports. `src/workflow/correlation.ts` and `src/workflow/cursor.ts` use only `node:crypto` or no imports respectively. `src/workflow/guarded-write.ts` uses `node:crypto`, `node:fs`, and `node:path`.

## Review notes

Check that any new audit or cursor field is added to the type guards, equality, freezing, and sequence validation together, and that `seq` handling for a first entry is intentional. In `src/workflow/budgets.ts`, verify latch, event, and patch-merging behaviour when only `modelClass` changes. In `src/workflow/conformance-corpus.ts` and `src/workflow/guard-catalogue.ts`, confirm digests still exclude the `digest` field and that probe expectations match live registry output. In `src/workflow/continuum-adapter.ts`, review env parsing, SQL escaping in `esc`, child-process timeouts, snapshot-before-publish ordering, and the `Ship` break on refused land. In `src/workflow/guarded-write.ts`, test dead-pid, expired, non-pid, and nested-lock paths, plus the case where directory `fsync` fails after rename.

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

- `src/workflow/audit-log.ts`
- `src/workflow/budgets.ts`
- `src/workflow/conformance-corpus.ts`
- `src/workflow/continuum-adapter.ts`
- `src/workflow/continuum-publish.py`
- `src/workflow/continuum/index.ts`
- `src/workflow/continuum/phase-state.machine.ts`
- `src/workflow/correlation.ts`
- `src/workflow/cursor.ts`
- `src/workflow/fsm-strict.ts`
- `src/workflow/gates.ts`
- `src/workflow/guard-catalogue.ts`
- `src/workflow/guarded-write.race-worker.ts`
- `src/workflow/guarded-write.ts`
- `src/workflow/harness-status.ts`
