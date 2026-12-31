<!-- openwiki:v1 {"module":"src/workflow (1/4)","sourcesHash":"1933e7b31916159585a0dc12c5545da88ffd97958fd7b7eba64c1ecadfae031d","sourceSha":"404579d2ffbb52d4a976a88f947259bf93e193fc","sources":["src/workflow/audit-log.ts","src/workflow/budgets.ts","src/workflow/chaos-drills.ts","src/workflow/claim-register.ts","src/workflow/conformance-corpus.ts","src/workflow/continuum-adapter.ts","src/workflow/continuum-publish.py","src/workflow/corpus-regen.ts","src/workflow/correlation.ts","src/workflow/cursor.ts","src/workflow/doctor-attestation.ts","src/workflow/fsm-strict.ts","src/workflow/gates.ts","src/workflow/guard-catalogue.ts","src/workflow/guarded-write.race-worker.ts","src/workflow/guarded-write.ts","src/workflow/harness-status.ts"]} -->
# src/workflow (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/workflow` implements phase-loop records, gates, budgets, recovery checks, and adapters that mirror or report loop state without owning the loop itself.

## Interface

- `src/workflow/audit-log.ts`: `AuditLogEntry`, `AuditLogInput`, `AuditLogContext`, `nextAuditSeq`, `createAuditLog`, `appendAuditEntry`, `auditInputFromGateOutcome`, `auditInputFromAuditRecord`, `isAuditLogEntry`, `isValidAuditLog`, `isAppendOnlyExtension`.
- `src/workflow/budgets.ts`: `budgetHtilId`, `NodeBudget`, `DEFAULT_LOOP_BUDGET`, `FallbackReason`, `BudgetLedger`, `createBudgetLedger` with `recordSpend`, `getSpend`, `getBudget`, `recordFallback`, `listFallbacks`, `summarizeNode`, `extendBudget`, `listBudgetEvents`.
- `src/workflow/chaos-drills.ts`: `DrillKind`, `DrillObservation`, `DrillResult`, `gradeDrill`, `gradeDrills`. `src/workflow/claim-register.ts`: `Claim`, `RegisterRow`, `ClaimRegister`, `buildClaimRegister`.
- `src/workflow/conformance-corpus.ts`: `ConformanceCorpus`, `buildConformanceCorpus`. `src/workflow/corpus-regen.ts`: `CorpusCase`, `LiveWalk`, `RegenReport`, `regenerateCorpus`.
- `src/workflow/continuum-adapter.ts`: `MirrorResult`, `continuumEnabled`, `deriveGraphId`, `deriveNodeId`, `receiptIdFor`, `mirrorEvent`, `mirrorRecordDiff`. `src/workflow/continuum-publish.py` takes `<​subject> <​json-file>` argv.
- `src/workflow/correlation.ts`: `ParsedCorrelationId`, `mintCorrelationId`, `isCorrelationId`, `parseCorrelationId`.
- `src/workflow/cursor.ts`: `MAIN_BRANCH_ID`, `Cursor`, `CursorCheckpointEntry`, `CursorBranchEntry`, `CursorEntry`, `CursorJournal`, `CursorErrorCode`, `CursorError`, `initialCursor`, `advanceCursor`, `createCursorJournal`, `appendEntry`, `appendCheckpoint`, `BranchOpened`, `openBranch`, `ResumeReport`, `resumeCheck`, `isCursor`, `isCursorEntry`.
- `src/workflow/doctor-attestation.ts`: `SubsystemReport`, `SealKind`, `DoctorAttestation`, `attestDoctor`, `verifyAttestation`.
- `src/workflow/fsm-strict.ts`: `FsmState`, `FsmEvent`, `FSM_STATES`, `FSM_EVENTS`, `FSM_TRANSITION_TABLE`, `FsmErrorKind`, `FsmError`, `nextEvents`, `isTerminal`, `InvalidTransitionError`, `StrictGateOptions`, `assertTransition`, `gateTransition`.
- `src/workflow/gates.ts`: `PROVE_IT_WORKS`, `SEQUENCE_VERIFIABLE_UNITS`, `TEST_BEHAVIOUR_NOT_IMPLEMENTATION`, `RefusalCode`, `CodedRefusal`, `refusalCodeForMessage`, `ShipEvidenceCheck`, `shipEvidenceRefusals`, `AttemptGateCheck`, `executeVerifyCommandRefusals`, `verifyTestCitationRefusals`.
- `src/workflow/guard-catalogue.ts`: `GuardCatalogue`, `buildGuardCatalogue`, `guardCatalogueNames`.
- `src/workflow/guarded-write.ts`: `ABSENT`, `ConcurrentWriteError`, `LockHeldError`, `hashContent`, `readGuarded`, `PlanningFileName`, `planningFilePath`, `writePlanningFile`, `updatePlanningFile`, `WriteGuardedOptions`, `writeGuarded`, `withGuardedLock`. `src/workflow/guarded-write.race-worker.ts` is an argv-driven child using `readGuarded`/`writeGuarded`.
- `src/workflow/harness-status.ts`: `ORCHESTRATION_ORDER`, `OrchestrationState`, `TerminalOrchestrationState`, `isTerminalOrchestrationState`, `formatPhaseStatusPlain`, `HtilHitlPayload`, `htilHITLPayload`, `ReadinessHead`, `ReadinessResult`, `verifyReadiness`, `HtilQueueItem`, `htilQueue`, `SteeringProposal`, `proposeSteering`, `PlanRepairSteering`, `PlanRepairHistoryEntry`, `PlanRepairResult`, `repairPlan`.

## Contracts

- `src/workflow/audit-log.ts` derives `seq` as last `seq + 1` or `1`, freezes copied entries and returned arrays, and passes present `reason` values, `GateOutcome.refusals`, and `AuditRecord` id/kind/result through `redactSecrets` in the shown builders. `isValidAuditLog` requires each following `seq` to equal previous `seq + 1`; `isAppendOnlyExtension` also requires prefix equality via `sameEntry`.
- `src/workflow/budgets.ts` sums token fields and `costUsd`, computes ratio as max of token and cost ratios, returns `warn80` at `>=0.8` and `block100` at `>=1.0` only on first crossing per ledger key until `extendBudget` changes `tokenLimit` or `costLimitUsd`; `extendBudget` always appends an `extension` event. Non-positive limits yield `0` when used is `0`, else `Infinity`.
- `src/workflow/chaos-drills.ts` returns `untested` for missing fields, and for `stale-bundle` when `bundleBehindLedger` is false; `gradeDrills` sets `proven` only for non-empty input with every verdict `recovered`. `src/workflow/claim-register.ts` maps `contradicts` to `refuted`, `supports` to `backed`, all other outcomes to `unbacked`; `clean` requires zero unbacked and zero refuted.
- `src/workflow/conformance-corpus.ts` and `src/workflow/guard-catalogue.ts` throw on duplicate walk ids, cell destinations missing, replay disagreement, registry/spec name or input-source mismatch, probe prose mismatch, or failing pass probes; both return SHA-256 digests over bodies excluding `digest`.
- `src/workflow/continuum-adapter.ts` returns refused `MirrorResult` values when disabled, when `LAND` evidence does not resolve, when history length does not grow, or on caught errors; `mirrorRecordDiff` returns `[]` when disabled.
- `src/workflow/correlation.ts` throws `RangeError` for non-finite or negative `nowMs`; `parseCorrelationId` returns `null` when `isCorrelationId` fails. `src/workflow/cursor.ts` throws `CursorError` for backwards step/journal movement, sequence conflicts, unknown branch points, and blank delta ids; `resumeCheck` returns a report instead of throwing.
- `src/workflow/fsm-strict.ts` throws `PhaseLoopCorruptError` for unknown state, empty/non-string event, or non-object carrier; `gateTransition` throws `InvalidTransitionError` for illegal transitions unless `strict: false`, in which case it returns `accepted: false` with `GATE_REFUSED`.
- `src/workflow/gates.ts` distinguishes absent from blank inputs: absent values pass only with the corresponding `allowAbsent*` flag, blank strings still refuse. `shipEvidenceRefusals` returns `[]` when presented/cited/stored preconditions in the code are not met.
- `src/workflow/guarded-write.ts` throws `ConcurrentWriteError` on hash mismatch under lock, `LockHeldError` after the wait budget, and only breaks locks for dead-pid bodies or locks older than 60,000 ms.

## Connections

- `src/workflow/audit-log.ts` imports `redactSecrets` from `../redact.ts` and types from `./phase-loop.ts`. `src/workflow/conformance-corpus.ts` imports `node:crypto` and FSM values/types from `./phase-loop.ts`. `src/workflow/continuum-adapter.ts` imports Node child-process, filesystem, OS, path, URL, and module APIs, types from `./phase-loop.ts`, dynamically requires `../continuum/kernel/phase-state.machine.ts` and `../continuum/kernel/xstate/xstate.esm.js`, and invokes `continuum-publish.py`. `src/workflow/continuum-publish.py` imports `nats` inside `main` and reads `CONTINUUM_NATS_URL` / `CONTINUUM_NATS_TOKEN_FILE`.
- `src/workflow/fsm-strict.ts` and `src/workflow/harness-status.ts` import from `./phase-loop.ts`; `src/workflow/guard-catalogue.ts` imports `node:crypto`, `FSM_SCHEMA_VERSION` from `./phase-loop.ts`, and precondition evaluation from `./preconditions.ts`. `src/workflow/guarded-write.ts` imports Node crypto/filesystem/path APIs and `fsyncDirectory` from `../durable-file.ts`. `src/workflow/budgets.ts`, `src/workflow/chaos-drills.ts`, `src/workflow/claim-register.ts`, and `src/workflow/corpus-regen.ts` show no imports.

## Review notes

- Check changes to sequence, freezing, redaction, latch-reset, digest-body, and lock-break logic against every exported validator and builder in the same file, not only the happy path.
- Check absent-versus-blank handling in `src/workflow/gates.ts` and corrupt-versus-illegal handling in `src/workflow/fsm-strict.ts` whenever refusal codes or messages change.
- Check `src/workflow/continuum-adapter.ts` env parsing, evidence resolution order, snapshot/transition/publish ordering, and SQL string construction whenever node, graph, receipt, or event mapping changes.
- Check output caps and field selection in `src/workflow/harness-status.ts` (`20` items, `8000` status chars, `200` summary/note chars) when adding status, queue, readiness, or repair fields.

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
- `src/workflow/chaos-drills.ts`
- `src/workflow/claim-register.ts`
- `src/workflow/conformance-corpus.ts`
- `src/workflow/continuum-adapter.ts`
- `src/workflow/continuum-publish.py`
- `src/workflow/corpus-regen.ts`
- `src/workflow/correlation.ts`
- `src/workflow/cursor.ts`
- `src/workflow/doctor-attestation.ts`
- `src/workflow/fsm-strict.ts`
- `src/workflow/gates.ts`
- `src/workflow/guard-catalogue.ts`
- `src/workflow/guarded-write.race-worker.ts`
- `src/workflow/guarded-write.ts`
- `src/workflow/harness-status.ts`
