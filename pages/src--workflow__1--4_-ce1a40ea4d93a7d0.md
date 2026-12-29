<!-- openwiki:v1 {"module":"src/workflow (1/4)","sourcesHash":"5f7c20ca79eac07d0df3803a03e77fe98848478894c8e758b1b92a0a55947f7a","sourceSha":"b90f2c51bdfddeed0eb1e9686d3368d0c887dca4","sources":["src/workflow/audit-log.ts","src/workflow/budgets.ts","src/workflow/conformance-corpus.ts","src/workflow/continuum-adapter.ts","src/workflow/continuum-publish.py","src/workflow/correlation.ts","src/workflow/cursor.ts","src/workflow/fsm-strict.ts","src/workflow/gates.ts","src/workflow/guard-catalogue.ts","src/workflow/guarded-write.race-worker.ts","src/workflow/guarded-write.ts","src/workflow/harness-status.ts","src/workflow/loop-contract.ts"]} -->
# src/workflow (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/workflow` provides append-only logs, budgets, FSM gates, published contract artefacts, guarded file writes, continuum mirroring, and bounded status views around the phase loop.

## Interface

- `src/workflow/audit-log.ts`: `AuditLogEntry`, `AuditLogInput`, `AuditLogContext`, `nextAuditSeq`, `createAuditLog`, `appendAuditEntry`, `auditInputFromGateOutcome`, `auditInputFromAuditRecord`, `isAuditLogEntry`, `isValidAuditLog`, `isAppendOnlyExtension`.
- `src/workflow/budgets.ts`: `budgetHtilId`, `NodeBudget`, `DEFAULT_LOOP_BUDGET`, `FallbackReason`, `BudgetLedger`, `createBudgetLedger` with `recordSpend`, `getSpend`, `getBudget`, `recordFallback`, `listFallbacks`, `summarizeNode`, `extendBudget`, `listBudgetEvents`.
- `src/workflow/conformance-corpus.ts`: `ConformanceCorpus`, `buildConformanceCorpus`. `src/workflow/loop-contract.ts`: `LoopContract`, `CorpusSummary`, `buildLoopContract`, `renderLoopContractReadme`. `src/workflow/guard-catalogue.ts`: `GuardCatalogue`, `buildGuardCatalogue`, `guardCatalogueNames`.
- `src/workflow/continuum-adapter.ts`: `MirrorResult`, `continuumEnabled`, `deriveGraphId`, `deriveNodeId`, `receiptIdFor`, `mirrorEvent`, `mirrorRecordDiff`. `src/workflow/continuum-publish.py` takes `<​subject> <​json-file>` argv and prints a publish ack.
- `src/workflow/correlation.ts`: `ParsedCorrelationId`, `mintCorrelationId`, `isCorrelationId`, `parseCorrelationId`. `src/workflow/cursor.ts`: `MAIN_BRANCH_ID`, `Cursor`, `CursorCheckpointEntry`, `CursorBranchEntry`, `CursorEntry`, `CursorJournal`, `CursorError`, `initialCursor`, `advanceCursor`, `createCursorJournal`, `appendEntry`, `appendCheckpoint`, `openBranch`, `BranchOpened`, `ResumeReport`, `resumeCheck`, `isCursor`, `isCursorEntry`.
- `src/workflow/fsm-strict.ts`: `FsmState`, `FsmEvent`, `FSM_STATES`, `FSM_EVENTS`, `FSM_TRANSITION_TABLE`, `FsmErrorKind`, `FsmError`, `InvalidTransitionError`, `nextEvents`, `isTerminal`, `assertTransition`, `StrictGateOptions`, `gateTransition`. `src/workflow/gates.ts`: `PROVE_IT_WORKS`, `SEQUENCE_VERIFIABLE_UNITS`, `TEST_BEHAVIOUR_NOT_IMPLEMENTATION`, `RefusalCode`, `CodedRefusal`, `refusalCodeForMessage`, `ShipEvidenceCheck`, `shipEvidenceRefusals`, `AttemptGateCheck`, `executeVerifyCommandRefusals`, `verifyTestCitationRefusals`.
- `src/workflow/guarded-write.ts`: `ABSENT`, `ConcurrentWriteError`, `LockHeldError`, `hashContent`, `readGuarded`, `PlanningFileName`, `planningFilePath`, `writePlanningFile`, `updatePlanningFile`, `WriteGuardedOptions`, `writeGuarded`, `withGuardedLock`. `src/workflow/guarded-write.race-worker.ts` exports nothing; it reads a base hash, prints `ready`, waits for stdin to close, then prints one result line per attempt.
- `src/workflow/harness-status.ts`: `ORCHESTRATION_ORDER`, `OrchestrationState`, `TerminalOrchestrationState`, `isTerminalOrchestrationState`, `formatPhaseStatusPlain`, `HtilHitlPayload`, `htilHITLPayload`, `orchestrationSummary`, `ReadinessHead`, `ReadinessResult`, `verifyReadiness`, `HtilQueueItem`, `htilQueue`, `SteeringProposal`, `proposeSteering`, `PlanRepairSteering`, `PlanRepairHistoryEntry`, `PlanRepairResult`, `repairPlan`.

## Contracts

- `src/workflow/audit-log.ts` derives `seq` as last `seq + 1` or `1`, freezes copied entries and returned arrays, and applies `redactAuditReason` to `reason` in `appendAuditEntry`, `auditInputFromGateOutcome`, and `auditInputFromAuditRecord`. `isValidAuditLog` requires each step to increase by exactly one; `isAppendOnlyExtension` also requires `prior` to match `next` entry-for-entry as a prefix. `isAuditLogEntry` requires integer `seq >= 1` and non-empty `from`, `to`, `event`, `actor`, `phaseId`, `at`.
- `src/workflow/budgets.ts` accumulates spend per `(runtimeId, nodeId)` key, computes ratio as max of token and cost ratios, returns `warn80` at `>= 0.8` and `block100` at `>= 1.0` only on first crossing per latch set, and records those crossings as events. `extendBudget` records an `extension` event on every call and clears warn/block latches only when `tokenLimit` or `costLimitUsd` actually changes. A non-positive limit yields ratio `Infinity` when used is positive, else `0`.
- `src/workflow/cursor.ts` throws `CursorError` with codes `CURSOR_MOVED_BACKWARDS`, `CURSOR_SEQ_CONFLICT`, `CURSOR_BRANCH_UNKNOWN`, `CURSOR_DELTA_INVALID`. `appendEntry` rejects non-integer, `<​ 1`, or not-after-tip sequences; `appendCheckpoint` stamps `cursor.journalSeq` to the new entry `seq`; `openBranch` requires a journaled checkpoint at `atSeq` and a non-blank `deltaId`. `resumeCheck` never throws for gaps, duplicates, malformed entries, or out-of-range cursors; it returns `ok: false` and `repairCandidate: true`.
- `src/workflow/fsm-strict.ts` treats unknown state or missing/non-string event as `PhaseLoopCorruptError` in both `assertTransition` and `gateTransition`. `gateTransition` defaults `strict` to `true`, throwing `InvalidTransitionError` for illegal pairs and returning a `GATE_REFUSED` `GateOutcome` only with `strict: false`. `MERGED` and `FAILED` map to empty event lists.
- `src/workflow/gates.ts` predicates return empty arrays to pass. Absent `verificationCommand`, `testRunId`, or evidence ref is refused unless the matching `allowAbsent...` option is `true`; present-but-blank values use distinct `BLANK_...` codes. `shipEvidenceRefusals` returns no opinion when no audit is presented, the cited id differs from the presented id, or the cited id resolves to no stored audit.
- `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, and `src/workflow/loop-contract.ts` throw instead of returning an artefact when validation fails: duplicate walk ids, walk/replay disagreement, empty matrix destinations, registry/spec name or input-source mismatch, probe prose mismatch, failing pass probes, unknown lifecycles, terminal states with outgoing transitions, non-sha256 catalogue digest, or a derived phase order that is not five phases. Digests are `sha256` hex of `JSON.stringify(body)` excluding the digest field.
- `src/workflow/guarded-write.ts` compares current hash to `expectedHash` under `<​path>.lock` and throws `ConcurrentWriteError` without calling `replaceFile` on mismatch. Writes go through a unique temp file, `fsyncSync`, rename, then directory fsync. Lock wait defaults to 30,000 ms before `LockHeldError`; a lock is taken over only when its body is a dead pid or its mtime is older than 60,000 ms, and a non-pid body is never treated as dead.
- `src/workflow/continuum-adapter.ts` returns `{ refused: true }` results when disabled, when `LAND` evidence does not resolve, when actor history length does not grow, or on caught errors. `mirrorRecordDiff` returns `[]` when disabled and stops mirroring further phases after a refused `Ship` landing. `src/workflow/correlation.ts` throws `RangeError` for non-finite or negative `nowMs` and accepts only `/^corr_[0-9a-z]{9}_[0-9a-z]{4}$/`.
- `src/workflow/harness-status.ts` caps rendered status at 8,000 chars, summaries and notes at 200 chars, and overdue/decision/queue/unmet lists at 20 entries. `proposeSteering` accepts only the next state in `ORCHESTRATION_ORDER`; other intents produce `to: "FAILED"`. `repairPlan` returns `scope-expansion-requires-hitl` with no changes when requested events fall outside `nextEvents` and `approvedScopeExpansion` is not `true`.

## Connections

- `src/workflow/audit-log.ts` imports `redactSecrets` from `../redact.ts` and types from `./phase-loop.ts`. `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, and `src/workflow/loop-contract.ts` import from `./phase-loop.ts`; the latter two also use `node:crypto`, and `loop-contract.ts` calls `buildGuardCatalogue` from `./guard-catalogue.ts`, which calls `evaluatePrecondition` and `PRECONDITION_REGISTRY` from `./preconditions.ts`.
- `src/workflow/budgets.ts`, `src/workflow/cursor.ts`, and `src/workflow/gates.ts` have no imports in the shown source. `src/workflow/fsm-strict.ts` imports `PhaseLoopCorruptError` and types from `./phase-loop.ts`. `src/workflow/harness-status.ts` imports types only from `./phase-loop.ts`. `src/workflow/correlation.ts` imports `randomInt` from `node:crypto`.
- `src/workflow/continuum-adapter.ts` uses `node:child_process`, `node:fs`, `node:os`, `node:path`, `node:url`, `node:module`, executes `bendsql` and a Python publish script, and lazily requires `../continuum/kernel/phase-state.machine.ts` and `../continuum/kernel/xstate/xstate.esm.js` inside `loadKernel`. `src/workflow/continuum-publish.py` imports `nats` inside `main` and reads its token from the file named by `CONTINUUM_NATS_TOKEN_FILE`.
- `src/workflow/guarded-write.ts` uses `node:crypto`, `node:fs`, and `node:path`; `src/workflow/guarded-write.race-worker.ts` calls `readGuarded` and `writeGuarded` from `./guarded-write.ts`.

## Review notes

- Check any new audit, budget-event, or status field for whether it bypasses `redactAuditReason` or the id/count-only rendering in `formatPhaseStatusPlain`, `verifyReadiness`, `htilQueue`, and `repairPlan`.
- Check `seq` derivation and prefix/gap logic together in `audit-log.ts` and `cursor.ts`; changes to one append path without the validators break `isValidAuditLog`, `isAppendOnlyExtension`, and `resumeCheck` assumptions.
- Check budget latch behaviour on `recordSpend` ordering, budget patches applied in the same call, and `extendBudget` with model-class-only patches, which record an event without resetting latches.
- Check artefact builders for ordering sensitivity: walk order, guard spec order, `JSON.stringify` field order, and phase derivation in `derivePhases` all change digests.
- Check `continuum-adapter.ts` env parsing, SQL string construction through `esc`, snapshot insert-before-delete ordering, and the `Ship` break in `mirrorRecordDiff`; check `guarded-write.ts` lock reaping, nested `heldLocks` handling, and errors thrown after rename in `replaceFile`.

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
