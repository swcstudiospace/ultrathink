<!-- openwiki:v1 {"module":"src/workflow (1/4)","sourcesHash":"6dcf96a1ce35a7d84988603baee1f57e89f04665067a3f511558e0b1da43be44","sourceSha":"02a586078d4cccb04055565ebcdb3df2c7740f80","sources":["src/workflow/audit-log.ts","src/workflow/budgets.ts","src/workflow/conformance-corpus.ts","src/workflow/continuum-adapter.ts","src/workflow/continuum-publish.py","src/workflow/correlation.ts","src/workflow/cursor.ts","src/workflow/fsm-strict.ts","src/workflow/gates.ts","src/workflow/guard-catalogue.ts","src/workflow/guarded-write.race-worker.ts","src/workflow/guarded-write.ts","src/workflow/harness-status.ts","src/workflow/loop-contract.ts"]} -->
# src/workflow (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the phase-loop contract artefacts, guards, accounting, persistence-adjacent helpers, and adapters that observe or mirror workflow state without owning the main transition logic in `src/workflow/phase-loop.ts`.

## Interface

- `src/workflow/audit-log.ts` exports `AuditLogEntry`, `AuditLogInput`, `AuditLogContext`, `nextAuditSeq`, `createAuditLog`, `appendAuditEntry`, `auditInputFromGateOutcome`, `auditInputFromAuditRecord`, `isAuditLogEntry`, `isValidAuditLog`, and `isAppendOnlyExtension`.
- `src/workflow/budgets.ts` exports `budgetHtilId`, `NodeBudget`, `DEFAULT_LOOP_BUDGET`, `BudgetLedger`, and `createBudgetLedger`; the ledger exposes `recordSpend`, `getSpend`, `getBudget`, `recordFallback`, `listFallbacks`, `summarizeNode`, `extendBudget`, and `listBudgetEvents`.
- `src/workflow/conformance-corpus.ts` exports `ConformanceCorpus` and `buildConformanceCorpus`; `src/workflow/guard-catalogue.ts` exports `GuardCatalogue`, `buildGuardCatalogue`, and `guardCatalogueNames`; `src/workflow/loop-contract.ts` exports `LoopContract`, `CorpusSummary`, `buildLoopContract`, and `renderLoopContractReadme`.
- `src/workflow/correlation.ts` exports `ParsedCorrelationId`, `mintCorrelationId`, `isCorrelationId`, and `parseCorrelationId`, using the format `corr_<​9 base36>_<​4 base36>`.
- `src/workflow/cursor.ts` exports `MAIN_BRANCH_ID`, `Cursor`, `CursorCheckpointEntry`, `CursorBranchEntry`, `CursorEntry`, `CursorJournal`, `CursorError`, `initialCursor`, `advanceCursor`, `createCursorJournal`, `appendEntry`, `appendCheckpoint`, `openBranch`, `resumeCheck`, `isCursor`, and `isCursorEntry`.
- `src/workflow/fsm-strict.ts` exports `FsmState`, `FsmEvent`, `FSM_STATES`, `FSM_EVENTS`, `FSM_TRANSITION_TABLE`, `FsmError`, `InvalidTransitionError`, `nextEvents`, `isTerminal`, `assertTransition`, and `gateTransition`; `src/workflow/gates.ts` exports `RefusalCode`, `CodedRefusal`, `refusalCodeForMessage`, `shipEvidenceRefusals`, `executeVerifyCommandRefusals`, and `verifyTestCitationRefusals`, plus the rule constants `PROVE_IT_WORKS`, `SEQUENCE_VERIFIABLE_UNITS`, and `TEST_BEHAVIOUR_NOT_IMPLEMENTATION`.
- `src/workflow/guarded-write.ts` exports `ABSENT`, `ConcurrentWriteError`, `LockHeldError`, `hashContent`, `readGuarded`, `planningFilePath`, `writePlanningFile`, `updatePlanningFile`, `writeGuarded`, and `withGuardedLock`; `src/workflow/guarded-write.race-worker.ts` is a child-process script that takes `<​path> <​attempts> <​payload>` and prints one result line per attempt.
- `src/workflow/continuum-adapter.ts` exports `MirrorResult`, `continuumEnabled`, `deriveGraphId`, `deriveNodeId`, `receiptIdFor`, `mirrorEvent`, and `mirrorRecordDiff`; `src/workflow/continuum-publish.py` is invoked as `<​subject> <​json-file>` and prints a publish acknowledgement.
- `src/workflow/harness-status.ts` exports `ORCHESTRATION_ORDER`, `isTerminalOrchestrationState`, `formatPhaseStatusPlain`, `htilHITLPayload`, `verifyReadiness`, `htilQueue`, `orchestrationSummary`, `proposeSteering`, and `repairPlan`, with their associated payload/result types.

## Contracts

- `src/workflow/audit-log.ts` derives `seq` from the last entry, starting at `1`, freezes copied entries and returned arrays, redacts present `reason` values through `redactSecrets`, and validates logs as entries whose `seq` increases by exactly one; `isAppendOnlyExtension` also requires the prior log to be an entry-for-entry prefix.
- `src/workflow/budgets.ts` accumulates spend per `(runtimeId, nodeId)`, computes ratio as the maximum of token and cost ratios, returns `warn80` at `>= 0.8` and `block100` at `>= 1.0` only on first crossing per latch, records first crossings, fallbacks, and extensions as events, and resets warn/block latches in `extendBudget` only when `tokenLimit` or `costLimitUsd` actually changes.
- `src/workflow/cursor.ts` throws `CursorError` with codes `CURSOR_MOVED_BACKWARDS`, `CURSOR_SEQ_CONFLICT`, `CURSOR_BRANCH_UNKNOWN`, or `CURSOR_DELTA_INVALID` for backwards step movement, sequence reuse or non-advancement, unknown branch points, and blank delta ids; `resumeCheck` does not throw for gaps, duplicates, malformed entries, or out-of-range cursors, but returns `ok: false` and `repairCandidate: true`.
- `src/workflow/fsm-strict.ts` throws `PhaseLoopCorruptError` for unknown states, missing/non-string events, or a non-object carrier even in non-strict mode; in strict mode (the default) illegal `[state, event]` pairs throw `InvalidTransitionError`, while `strict: false` returns a `GateOutcome` with `accepted: false` and refusal code `GATE_REFUSED`.
- `src/workflow/gates.ts` returns coded refusals for missing or blank Execute `verificationCommand`, Verify `testRunId`, and Ship evidence references, with explicit `allowAbsent...` options suppressing only the absent-input cases; `shipEvidenceRefusals` is silent when no audit is presented, the cited id differs from the presented id, or no stored audit resolves.
- `src/workflow/guarded-write.ts` re-reads under `<​path>.lock` and throws `ConcurrentWriteError` without calling the replace step when the current hash differs from `expectedHash`; it throws `LockHeldError` after the wait budget, creates the replacement via a unique temp file, fsync, rename, and directory fsync, and breaks a held lock only when the body parses as a dead pid or the lock mtime is older than `60_000` ms.
- `src/workflow/continuum-adapter.ts` returns `[]` or a refused `MirrorResult` when disabled, checks LAND evidence against `continuum_receipts` before restoring or creating the actor, treats unchanged machine history length as a refusal, inserts the transition row before persisting the snapshot and publishing, and catches mirror exceptions into a refused result with `console.warn`.
- `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, and `src/workflow/loop-contract.ts` throw during build on duplicate walk ids, walk/replay disagreement, registry/spec name or input-source mismatch, probe prose mismatch, failing pass probes, missing transition destinations, unknown lifecycles, terminal states with outgoing cells, non-five-phase derivation, or a malformed guard-catalogue digest; digests are `sha256` hex over `JSON.stringify` of the artefact body excluding the digest field.
- `src/workflow/correlation.ts` throws `RangeError` for non-finite or negative `nowMs`; `src/workflow/harness-status.ts` caps rendered status at 8000 chars, summaries and notes at 200 chars, and several listed collections at 20 items, and `proposeSteering` maps non-next, unknown, repeated, or terminal-state intents to `FAILED`.

## Connections

- `src/workflow/audit-log.ts` imports `redactSecrets` from `src/redact.ts` and types from `src/workflow/phase-loop.ts`; `src/workflow/budgets.ts` has no imports in the shown source.
- `src/workflow/conformance-corpus.ts` and `src/workflow/loop-contract.ts` import `FSM_SCHEMA_VERSION`, `PHASE_LIFECYCLES`, `phaseStateTransitions`, and related types from `src/workflow/phase-loop.ts`, use `node:crypto`, and `src/workflow/loop-contract.ts` also calls `buildGuardCatalogue` from `src/workflow/guard-catalogue.ts`, which in turn uses `evaluatePrecondition` and `PRECONDITION_REGISTRY` from `src/workflow/preconditions.ts`.
- `src/workflow/fsm-strict.ts` imports `PhaseLoopCorruptError` and types from `src/workflow/phase-loop.ts`; `src/workflow/cursor.ts` and `src/workflow/gates.ts` have no imports in the shown source.
- `src/workflow/guarded-write.ts` uses `node:crypto`, `node:fs`, `node:path`, and `fsyncDirectory` from `src/durable-file.ts`; its race worker imports `readGuarded` and `writeGuarded` from `src/workflow/guarded-write.ts`.
- `src/workflow/continuum-adapter.ts` uses `node:child_process`, `node:fs`, `node:os`, `node:path`, `node:url`, and `node:module`, dynamically requires `../continuum/kernel/phase-state.machine.ts` and `../continuum/kernel/xstate/xstate.esm.js`, shells out to `bendsql` and to `src/workflow/continuum-publish.py`, which imports the Python `nats` package and reads its token from the file named by `CONTINUUM_NATS_TOKEN_FILE`.
- `src/workflow/correlation.ts` uses `randomInt` from `node:crypto`; `src/workflow/harness-status.ts` imports only types from `src/workflow/phase-loop.ts`.

## Review notes

- Check any change to redaction, freezing, or sequence derivation in `src/workflow/audit-log.ts` against append-only validation and against builders that join refusal or audit fields into `reason`.
- Check budget changes for latch behaviour: repeated crossings return `ok` until an `extendBudget` call changes a numeric limit, `modelClass`-only patches record an extension event without resetting latches, and non-positive limits produce ratio `0` for zero use and `Infinity` for positive use.
- Check cursor changes for the branch-local backwards scan in `appendCheckpoint`, the `branch-<​seq>` naming from the next journal sequence, and `resumeCheck` coverage of malformed entries before duplicate/gap reporting.
- Check FSM and gate changes together: terminal states `MERGED` and `FAILED` have empty event lists, `audit_recorded` is only a self-loop on `EXECUTING`/`VERIFYING`, `blocker_raised` is present on non-terminal progression states, and prose-to-code mapping in `refusalCodeForMessage` depends on exact message prefixes and substrings.
- Check guarded-write changes for lock-body handling: non-pid bodies are never treated as dead, removal renames then conditionally re-links the lock, same-process held locks bypass waiting through `heldLocks`, and a directory-fsync failure occurs after rename.
- Check continuum changes for the disabled-env values in `continuumEnabled`, the SQL escaping in `esc`, snapshot insert-before-delete ordering, the Ship-break when the preceding Verify node does not land, and the rework index derivation from `phaseOrder` in `mirrorRecordDiff`.
- Check harness-status changes for duplicated SLA hours and severity ranks relative to their local definitions, NaN propagation for missing/unparseable timestamps, ordering of overdue HTIL entries before the blocker in `verifyReadiness`, and the subset test in repair rollback resolution.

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

- `src/workflow/audit-log.ts`
- `src/workflow/budgets.ts`
- `src/workflow/conformance-corpus.ts`
- `src/workflow/continuum-adapter.ts`
- `src/workflow/continuum-publish.py`
- `src/workflow/correlation.ts`
- `src/workflow/cursor.ts`
- `src/workflow/fsm-strict.ts`
- `src/workflow/gates.ts`
- `src/workflow/guard-catalogue.ts`
- `src/workflow/guarded-write.race-worker.ts`
- `src/workflow/guarded-write.ts`
- `src/workflow/harness-status.ts`
- `src/workflow/loop-contract.ts`
