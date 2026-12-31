<!-- openwiki:v1 {"module":"src/workflow (3/4)","sourcesHash":"e82cb6a5cafa8fe7df8fe93c3cf7a52114a346638dee9b10f8db567daa595515","sourceSha":"dd29c1dba2cfc8603705f219f6fbd6bda893da2a","sources":["src/workflow/phase-loop.ts","src/workflow/preconditions.ts"]} -->
# src/workflow (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part implements the gated Discuss–Plan–Execute–Verify–Ship lifecycle for a runtime, including HTIL items, audits, override decisions, budgets, checkpoints, and derived operator status.

## Interface (exported names and what calls them)

In `src/workflow/phase-loop.ts`: `attemptPhase`, `confirmShip`, `open`, `resolve`, `escalateHtilEntry`, `recordAudit`, `recordOverrideDecision`, `approveDecision`, `revokeDecision`, `repairRuntimeMarker`, `cleanupPhaseLoop`, `checkpointPhaseLoop`, and `restorePhaseLoop` mutate or restore a `PhaseLoopState` through the private `transition` or `commitStoreMutation` helpers. `phaseLoopStatus`, `deriveLifecycle`, `resumeLifecycle`, `isGraphPointerStale`, `planAttemptDelta`, `isDecisionLive`, `isQuorumMet`, and `decisionRefusals` are read-only derivations. `isVisitedPhaseSequence`, `nextEvents`, `phaseStateTransitions`, `nextPhaseStates`, `isLegalPhaseTransition`, and `replayPhaseLifecycle` expose `PHASE_STATE_MATRIX` and `PHASE_LIFECYCLES`. `setActiveGraphContext`, `setReconcileResult`, `clearReconcileResult`, `budgetLedgerFor`, `clearBudgetLedgers`, and `resetPhaseLoopStateForTests` manage module-level maps. Exported types include `PhaseName`, `PhaseAttemptInput`, `ShipConfirmationInput`, `AuditRecord`, `OverrideDecision`, `HtilEntry`, `HtilResolution`, `GateOutcome`, `ShipConfirmation`, `PhaseLoopState`, `PhaseLoopStatus`, `AttemptDelta`, `AttemptPlan`, and `RestoreReport`; `FsmError` is re-exported and `PhaseLoopCorruptError` is defined here.

In `src/workflow/preconditions.ts`: `evaluatePrecondition` dispatches by `inputSource` to `planGate`, `shipConfirmation`, `htilSla`, `quorum`, `workbookComplete`, `budgetGate`, and `trainProof`, also collected as `PRECONDITION_REGISTRY`.

No external call sites are shown in the given source.

## Contracts (invariants and failure behaviour the code enforces)

Most gated calls return `GateOutcome` with parallel `refusals` and `refusalCodes`; a non-empty refusal list means the row mutation in that helper is not applied. `attemptPhase` requires connection, a legal next phase via the phase-loop chart, Execute uplift/clarification gates, verification-command and test-citation gates from `src/workflow/phase-loop.ts`'s imported gate helpers, and budget blocks. `Ship` is not accepted through `attemptPhase`.

`confirmShip` collects failures for after-Verify, Verify-last, connection, close record, workbook completeness, train proof, and every open HTIL entry. A close record is either a previously recorded passing audit matching id, kind, and `recordedAt` plus evidence rules, or a complete, live, quorum-met override; the recorded override with the same id takes precedence over the presented one.

HTIL `done` requires evidence and resolver fields; `deferred` requires a recorded decision. Budget entries accept only an extension or scope-cut exit, never deferral. Override expiry uses strict ISO parsing; revoked, expired, invalid-quorum, or quorum-short decisions produce refusals in `decisionRefusals`.

`snapshot` throws `PhaseLoopCorruptError` when `phaseOrder` is not a legal walk. Store-backed mutation retries up to three compare-and-swap attempts, wraps store failures as transient `FsmError`, and throws `PhaseLoopCorruptError` for quarantined records. `cleanupPhaseLoop` and `checkpointPhaseLoop` throw `FsmError` on guard failures instead of returning `GateOutcome`.

## Connections (what it depends on)

`src/workflow/phase-loop.ts` imports from `src/workflow/gates.ts`, `src/workflow/budgets.ts`, `src/workflow/cursor.ts`, `src/workflow/fsm-strict.ts`, `src/workflow/preconditions.ts`, and `src/workflow/train-proof.ts`. It also depends on the continuum phase-loop machine and adapter, graph-pointer commit, workbook/step progress, and the `PhaseLoopStore` types. `src/workflow/preconditions.ts` imports `decisionRefusals` and types from `src/workflow/phase-loop.ts`, while `src/workflow/phase-loop.ts` imports `evaluatePrecondition` from `src/workflow/preconditions.ts`.

## Review notes (what to check when it changes)

Check refusal order and completeness, especially first-failure paths in `applyAttempt` versus all-failures collection in `applyShipConfirmation`. Verify `refusals` and `refusalCodes` stay parallel after `normalizeRefusals`. Check strict-mode FSM gating, `afterShip` ungated paths, terminal-lifecycle guards, and that refused unrecorded transitions do not persist precondition outcomes, graph ids, correlation ids, or workbook refs. Review CAS retry behaviour, the 50-record transition ring versus cumulative counters, cursor journal appends, snapshot copying, and any change to decision expiry or quorum handling.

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

- `src/workflow/phase-loop.ts`
- `src/workflow/preconditions.ts`
