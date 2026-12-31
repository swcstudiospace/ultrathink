<!-- openwiki:v1 {"module":"src/workflow (1/4)","sourcesHash":"e13d34e190efa2500028a7700bda1aaaea6d2bc3cc6e178e7ee753304fdcf86a","sourceSha":"dd29c1dba2cfc8603705f219f6fbd6bda893da2a","sources":["src/workflow/audit-log.ts","src/workflow/budgets.ts","src/workflow/conformance-corpus.ts","src/workflow/continuum-adapter.ts","src/workflow/continuum-publish.py","src/workflow/correlation.ts","src/workflow/cursor.ts","src/workflow/fsm-strict.ts","src/workflow/gates.ts","src/workflow/guard-catalogue.ts","src/workflow/guarded-write.race-worker.ts","src/workflow/guarded-write.ts","src/workflow/harness-status.ts","src/workflow/loop-contract.ts","src/workflow/phase-loop-log.ts","src/workflow/phase-loop-log.worker.ts"]} -->
# src/workflow (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides append-only logs, budgets, cursors, gates, contract artefacts, and adapters around the phase-loop state machine in `src/workflow/phase-loop.ts`.

## Interface

- `src/workflow/audit-log.ts` exports `AuditLogEntry`, `AuditLogInput`, `AuditLogContext`, `nextAuditSeq`, `createAuditLog`, `appendAuditEntry`, `auditInputFromGateOutcome`, `auditInputFromAuditRecord`, `isAuditLogEntry`, `isValidAuditLog`, and `isAppendOnlyExtension`; no caller is shown in the provided sources.
- `src/workflow/budgets.ts` exports `budgetHtilId`, `NodeBudget`, `DEFAULT_LOOP_BUDGET`, and `createBudgetLedger`, whose ledger exposes `recordSpend`, `getSpend`, `getBudget`, `recordFallback`, `listFallbacks`, `summarizeNode`, `extendBudget`, and `listBudgetEvents`.
- `src/workflow/cursor.ts` exports `Cursor`, `CursorEntry`, `CursorJournal`, `CursorError`, `initialCursor`, `advanceCursor`, `createCursorJournal`, `appendEntry`, `appendCheckpoint`, `openBranch`, `resumeCheck`, `isCursor`, and `isCursorEntry`.
- `src/workflow/fsm-strict.ts` exports `FSM_STATES`, `FSM_EVENTS`, `FSM_TRANSITION_TABLE`, `FsmError`, `InvalidTransitionError`, `nextEvents`, `isTerminal`, `assertTransition`, and `gateTransition`; `src/workflow/gates.ts` exports `refusalCodeForMessage`, `shipEvidenceRefusals`, `executeVerifyCommandRefusals`, and `verifyTestCitationRefusals`, each returning `CodedRefusal` values.
- `src/workflow/guard-catalogue.ts` exports `buildGuardCatalogue` and `guardCatalogueNames`; `src/workflow/loop-contract.ts` exports `buildLoopContract` and `renderLoopContractReadme` and calls `buildGuardCatalogue` internally. `src/workflow/conformance-corpus.ts` exports `buildConformanceCorpus`.
- `src/workflow/correlation.ts` exports `mintCorrelationId`, `isCorrelationId`, and `parseCorrelationId`. `src/workflow/guarded-write.ts` exports `ABSENT`, `ConcurrentWriteError`, `LockHeldError`, `hashContent`, `readGuarded`, `planningFilePath`, `writePlanningFile`, `updatePlanningFile`, `writeGuarded`, and `withGuardedLock`; `src/workflow/guarded-write.race-worker.ts` calls `readGuarded` and `writeGuarded`.
- `src/workflow/continuum-adapter.ts` exports `continuumEnabled`, `deriveGraphId`, `deriveNodeId`, `receiptIdFor`, `mirrorEvent`, and `mirrorRecordDiff`; `mirrorRecordDiff` calls `mirrorEvent` internally. `src/workflow/continuum-publish.py` takes a subject and JSON file as arguments. `src/workflow/harness-status.ts` exports `formatPhaseStatusPlain`, `htilHITLPayload`, `orchestrationSummary`, `verifyReadiness`, `htilQueue`, `proposeSteering`, and `repairPlan`. `src/workflow/phase-loop-log.ts` exports `recordChange`, `foldPhaseLoopLog`, and `recordStanding`; `src/workflow/phase-loop-log.worker.ts` calls `open` and `fileStore` from other workflow files.

## Contracts

- In `src/workflow/audit-log.ts`, `appendAuditEntry` derives `seq` from the last entry, copies and freezes entries, freezes the returned array, and passes a present `reason` through `redactSecrets` before storing it. `isValidAuditLog` requires each step to increase `seq` by exactly one; `isAppendOnlyExtension` also requires the prior entries to match entry-for-entry.
- In `src/workflow/budgets.ts`, usage ratio is the maximum of token and cost ratios; a non-positive limit gives ratio `0` when unused and positive infinity when used. `recordSpend` returns `warn80` at ratio at least `0.8` and `block100` at least `1.0` only on first crossing per key; later crossings return `ok` until `extendBudget` changes a limit, which deletes the warn/block latches for that key. First crossings, fallbacks, and extensions are appended to the per-runtime event list.
- In `src/workflow/cursor.ts`, `advanceCursor` throws `CursorError` with code `CURSOR_MOVED_BACKWARDS` for a lower `stepIndex`. `appendEntry` throws `CURSOR_SEQ_CONFLICT` for a non-integer, sub-1, or already-journaled/not-after-tip `seq`. `appendCheckpoint` throws `CURSOR_MOVED_BACKWARDS` when the cursor is behind the branch's last checkpoint. `openBranch` throws `CURSOR_DELTA_INVALID` for a blank delta id and `CURSOR_BRANCH_UNKNOWN` when `atSeq` is not a journaled checkpoint. `resumeCheck` returns a `ResumeReport` with `ok: false` and `repairCandidate: true` instead of throwing for malformed entries, gaps, duplicates, or an out-of-range cursor.
- In `src/workflow/fsm-strict.ts`, unknown state, missing or non-string event, and non-object carrier throw `PhaseLoopCorruptError`. An illegal transition throws `InvalidTransitionError` when strict, which is the default, and returns a `GateOutcome` with refusal code `GATE_REFUSED` when `strict: false`. Terminal states `MERGED` and `FAILED` have empty legal-event lists.
- In `src/workflow/gates.ts`, an empty refusal array means pass. Absent `verificationCommand`, `testRunId`, or evidence returns a `MISSING_*` refusal unless the corresponding `allowAbsent*` option is `true`; present-but-blank values return `BLANK_*` refusals without that escape. `shipEvidenceRefusals` returns no refusals when no audit is presented, the cited id differs from the presented id, or the cited id resolves to no stored audit.
- In `src/workflow/guarded-write.ts`, `writeGuarded` re-reads under `<​path>.lock` and throws `ConcurrentWriteError` before replacing the file when the hash differs. Replacement writes a unique temp file, fsyncs it, renames it, then fsyncs the directory. Lock takeover requires a dead pid body or a lock older than 60,000 ms; a non-pid body is not treated as dead. After the wait budget, `LockHeldError` is thrown.
- In `src/workflow/correlation.ts`, `mintCorrelationId` throws `RangeError` for negative or non-finite input; `parseCorrelationId` returns `null` when the format check fails.
- In `src/workflow/continuum-adapter.ts`, `mirrorEvent` returns `{refused: true}` when disabled, when a `LAND` evidence reference does not resolve, when machine history does not grow, or when an exception is caught; caught exceptions are also logged with `console.warn`. `mirrorRecordDiff` returns an empty array when disabled.
- `buildConformanceCorpus`, `buildGuardCatalogue`, and `buildLoopContract` throw on duplicate ids, probe mismatches, unknown lifecycles, terminal states with outgoing transitions, or malformed digests. Each computes its digest as SHA-256 of the JSON body excluding the digest field. `foldPhaseLoopLog` in `src/workflow/phase-loop-log.ts` throws `RunLogError` when a chart move is refused or the folded lifecycle disagrees with the entry.

## Connections

- `src/workflow/audit-log.ts` depends on `redactSecrets` from `src/redact.ts` and types from `src/workflow/phase-loop.ts`. `src/workflow/continuum-adapter.ts` depends on Node `child_process`, `fs`, `os`, `path`, `url`, and `module`, and dynamically requires the continuum kernel and XState files. `src/workflow/phase-loop-log.ts` depends on `src/continuum/kernel/phase-loop.machine.ts`, `src/continuum/run-log.ts`, and types from `src/workflow/phase-loop-store.ts`. `src/workflow/guarded-write.ts` depends on `fsyncDirectory` from `src/durable-file.ts`. `src/workflow/guard-catalogue.ts` depends on `src/workflow/preconditions.ts`; `src/workflow/conformance-corpus.ts`, `src/workflow/guard-catalogue.ts`, and `src/workflow/loop-contract.ts` depend on Node `crypto`. `src/workflow/continuum-publish.py` depends on the `nats` Python package and the `CONTINUUM_NATS_URL` and `CONTINUUM_NATS_TOKEN_FILE` environment variables.

## Review notes

- Check that changes to `src/workflow/audit-log.ts` and `src/workflow/cursor.ts` preserve derived sequence numbers, frozen copies, and typed refusals rather than mutating inputs. Check that new reason-bearing paths in `src/workflow/audit-log.ts` still pass through `redactSecrets`.
- Check that changes to `src/workflow/budgets.ts` preserve first-crossing latching and latch reset only when a limit value actually changes. Check that `src/workflow/gates.ts` keeps absent and blank inputs distinct and that any new absence escape requires an explicit caller option.
- Check that changes to `src/workflow/fsm-strict.ts`, `src/workflow/guard-catalogue.ts`, `src/workflow/loop-contract.ts`, and `src/workflow/conformance-corpus.ts` keep the transition table, probes, and generated digests in agreement, since builders throw on mismatch. Check that `src/workflow/guarded-write.ts` still compares the hash under the lock before rename and removes only locks whose body still matches.
- Check that additions to `src/workflow/harness-status.ts` respect the existing output caps of 20 items, 200 characters per note, and 8,000 characters for `formatPhaseStatusPlain`. Check that `src/workflow/continuum-adapter.ts` still resolves `LAND` evidence before creating or restoring an actor and still returns refusal results instead of propagating mirror exceptions.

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
- `src/workflow/phase-loop-log.ts`
- `src/workflow/phase-loop-log.worker.ts`
