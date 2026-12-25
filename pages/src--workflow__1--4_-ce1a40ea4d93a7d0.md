<!-- openwiki:v1 {"module":"src/workflow (1/4)","sourcesHash":"78b767bb143d67e6cb2556e9f177ca0e05e24046dd88a6ecee5237f54e8ffed7","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["src/workflow/audit-log.ts","src/workflow/budgets.ts","src/workflow/conformance-corpus.ts","src/workflow/correlation.ts","src/workflow/cursor.ts","src/workflow/fsm-strict.ts","src/workflow/gates.ts","src/workflow/guard-catalogue.ts","src/workflow/guarded-write.race-worker.ts","src/workflow/guarded-write.ts","src/workflow/harness-status.ts","src/workflow/loop-contract.ts"]} -->
# src/workflow (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the pure workflow primitives, gates, ledgers, and generated contract artefacts that support the phase loop in `src/workflow`.

## Interface

- `src/workflow/audit-log.ts` exports `AuditLogEntry`, `AuditLogInput`, `AuditLogContext`, `nextAuditSeq`, `createAuditLog`, `appendAuditEntry`, `auditInputFromGateOutcome`, `auditInputFromAuditRecord`, `isAuditLogEntry`, `isValidAuditLog`, and `isAppendOnlyExtension`.
- `src/workflow/budgets.ts` exports `budgetHtilId`, `NodeBudget`, `DEFAULT_LOOP_BUDGET`, `FallbackReason`, `BudgetLedger`, and `createBudgetLedger`; the ledger exposes `recordSpend`, `getSpend`, `getBudget`, `recordFallback`, `listFallbacks`, `summarizeNode`, `extendBudget`, and `listBudgetEvents`.
- `src/workflow/conformance-corpus.ts` exports `ConformanceCorpus` and `buildConformanceCorpus`; `src/workflow/loop-contract.ts` exports `LoopContract`, `CorpusSummary`, `buildLoopContract`, and `renderLoopContractReadme`; `src/workflow/guard-catalogue.ts` exports `GuardCatalogue`, `buildGuardCatalogue`, and `guardCatalogueNames`.
- `src/workflow/correlation.ts` exports `ParsedCorrelationId`, `mintCorrelationId`, `isCorrelationId`, and `parseCorrelationId`.
- `src/workflow/cursor.ts` exports `MAIN_BRANCH_ID`, `Cursor`, `CursorCheckpointEntry`, `CursorBranchEntry`, `CursorEntry`, `CursorJournal`, `CursorErrorCode`, `CursorError`, `BranchOpened`, `ResumeReport`, `initialCursor`, `advanceCursor`, `createCursorJournal`, `appendEntry`, `appendCheckpoint`, `openBranch`, `resumeCheck`, `isCursor`, and `isCursorEntry`.
- `src/workflow/fsm-strict.ts` exports `FsmState`, `FsmEvent`, `FSM_STATES`, `FSM_EVENTS`, `FSM_TRANSITION_TABLE`, `FsmErrorKind`, `FsmError`, `InvalidTransitionError`, `StrictGateOptions`, `nextEvents`, `isTerminal`, `assertTransition`, and `gateTransition`.
- `src/workflow/gates.ts` exports `PROVE_IT_WORKS`, `SEQUENCE_VERIFIABLE_UNITS`, `TEST_BEHAVIOUR_NOT_IMPLEMENTATION`, `RefusalCode`, `CodedRefusal`, `refusalCodeForMessage`, `ShipEvidenceCheck`, `shipEvidenceRefusals`, `AttemptGateCheck`, `executeVerifyCommandRefusals`, and `verifyTestCitationRefusals`.
- `src/workflow/guarded-write.ts` exports `ABSENT`, `ConcurrentWriteError`, `LockHeldError`, `PlanningFileName`, `WriteGuardedOptions`, `hashContent`, `readGuarded`, `planningFilePath`, `writePlanningFile`, `updatePlanningFile`, `writeGuarded`, and `withGuardedLock`. `src/workflow/guarded-write.race-worker.ts` is a child-process script that calls `readGuarded` and `writeGuarded`.
- `src/workflow/harness-status.ts` exports `ORCHESTRATION_ORDER`, `OrchestrationState`, `TerminalOrchestrationState`, `isTerminalOrchestrationState`, `formatPhaseStatusPlain`, `HtilHitlPayload`, `htilHITLPayload`, `orchestrationSummary`, `ReadinessHead`, `ReadinessResult`, `verifyReadiness`, `HtilQueueItem`, `htilQueue`, `SteeringProposal`, `proposeSteering`, `PlanRepairSteering`, `PlanRepairHistoryEntry`, `PlanRepairResult`, and `repairPlan`. Within the shown sources, `buildLoopContract` calls `buildGuardCatalogue`, `repairPlan` calls `proposeSteering`, and `htilQueue` calls `htilHITLPayload`.

## Contracts

- `src/workflow/audit-log.ts` derives `seq` as last `seq + 1` or `1`, freezes copied entries and returned arrays, redacts `reason` via its local wrapper on append and in both builders, and validates logs by entry shape plus consecutive `seq`. `isAppendOnlyExtension` also requires prefix equality via its entry comparison.
- `src/workflow/budgets.ts` sums token fields and cost, takes the maximum token or cost ratio, returns `warn80` at `>=0.8` and `block100` at `>=1.0`, latches each signal per runtime/node key until `extendBudget` changes `tokenLimit` or `costLimitUsd`, and records first crossings, fallbacks, and extensions as events. A non-positive limit yields ratio `0` when unused and infinity when used.
- `src/workflow/correlation.ts` throws `RangeError` for negative or non-finite `nowMs`; `parseCorrelationId` returns `null` when `isCorrelationId` fails.
- `src/workflow/cursor.ts` throws `CursorError` with codes `CURSOR_MOVED_BACKWARDS`, `CURSOR_SEQ_CONFLICT`, `CURSOR_BRANCH_UNKNOWN`, or `CURSOR_DELTA_INVALID`; `resumeCheck` returns a report with `ok`, `gaps`, `duplicates`, and `repairCandidate` instead of throwing for gaps, duplicates, malformed entries, or out-of-range cursors.
- `src/workflow/fsm-strict.ts` throws `PhaseLoopCorruptError` for unknown state, empty or non-string event, or non-object carrier; `gateTransition` throws `InvalidTransitionError` for illegal transitions by default and returns a `GateOutcome` refusal with code `GATE_REFUSED` when `strict: false`. Terminal states `MERGED` and `FAILED` have no legal events.
- `src/workflow/gates.ts` returns empty arrays for passes; absent `verificationCommand`, `testRunId`, or evidence refuses unless the corresponding `allowAbsent*` option is `true`, while blank strings refuse without that bypass.
- `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, and `src/workflow/loop-contract.ts` throw on duplicate walk ids, replay disagreement, registry/spec mismatch, probe mismatch, unknown lifecycles, terminal outgoing transitions, malformed catalogue digest, or a derived phase order other than five phases; digests are SHA-256 over `JSON.stringify` of the body excluding `digest`.
- `src/workflow/guarded-write.ts` throws `ConcurrentWriteError` on hash mismatch without replacing the file, and `LockHeldError` after the lock wait; replacement writes a unique temp file, fsyncs it, renames it, then fsyncs the directory.
- `src/workflow/harness-status.ts` caps plain status at 8000 chars, summaries and notes at 200 chars, and several lists at 20 items; `verifyReadiness` returns `ready` only when its `unmet` list is empty.

## Connections

- `src/workflow/audit-log.ts` depends on `redactSecrets` from `../redact.ts` and types from `src/workflow/phase-loop.ts`; `src/workflow/fsm-strict.ts`, `src/workflow/gates.ts` consumers, `src/workflow/conformance-corpus.ts`, `src/workflow/loop-contract.ts`, and `src/workflow/harness-status.ts` also use `phase-loop.ts` types or values shown in their imports.
- `src/workflow/guard-catalogue.ts` depends on `PRECONDITION_REGISTRY` and `evaluatePrecondition` from `src/workflow/preconditions.ts`; `src/workflow/loop-contract.ts` composes `buildGuardCatalogue`.
- `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, `src/workflow/loop-contract.ts`, and `src/workflow/guarded-write.ts` use `node:crypto`; `src/workflow/correlation.ts` uses `randomInt` from `node:crypto`. `src/workflow/guarded-write.ts` uses `node:fs` and `node:path`; its race worker uses `Bun.stdin`.

## Review notes

- Check any change to sequence derivation, freezing, or key handling in `src/workflow/audit-log.ts` and `src/workflow/cursor.ts`, including explicit-`seq` and branch-tip cases.
- Check ratio, latch, patch-filtering, and event-recording changes in `src/workflow/budgets.ts`, especially whether `modelClass`-only extensions leave latches unchanged in code.
- Check probe strings, registry names, phase-walk assumptions, and digest inputs when editing `src/workflow/guard-catalogue.ts`, `src/workflow/conformance-corpus.ts`, or `src/workflow/loop-contract.ts`; exact prose and field order affect outputs.
- Check refusal-code precedence in `refusalCodeForMessage` and the silent-return branches in `shipEvidenceRefusals` in `src/workflow/gates.ts`.
- Check lock acquisition, stale-lock removal, reentrancy via the in-process held set, and temp-file cleanup in `src/workflow/guarded-write.ts`.
- Check caps, sorting, timestamp parsing, and which fields are emitted in `src/workflow/harness-status.ts`, particularly paths that derive `expired` from refusal text or map lifecycles to orchestration states.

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

- `src/workflow/audit-log.ts`
- `src/workflow/budgets.ts`
- `src/workflow/conformance-corpus.ts`
- `src/workflow/correlation.ts`
- `src/workflow/cursor.ts`
- `src/workflow/fsm-strict.ts`
- `src/workflow/gates.ts`
- `src/workflow/guard-catalogue.ts`
- `src/workflow/guarded-write.race-worker.ts`
- `src/workflow/guarded-write.ts`
- `src/workflow/harness-status.ts`
- `src/workflow/loop-contract.ts`
