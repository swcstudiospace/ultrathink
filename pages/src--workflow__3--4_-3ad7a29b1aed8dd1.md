<!-- openwiki:v1 {"module":"src/workflow (3/4)","sourcesHash":"f3c04dd30219b94ce9f6a744fb320687ad821d45537660928723e41c8c6cc1b8","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/workflow/phase-loop.ts","src/workflow/preconditions.ts"]} -->
# src/workflow (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase records and gates the Discuss–Plan–Execute–Verify–Ship lifecycle for a runtime, including human items, audits, overrides, budgets, and resume state.

## Interface

In `src/workflow/phase-loop.ts`, exported functions are `attemptPhase`, `confirmShip`, `open`, `resolve`, `escalateHtilEntry`, `recordAudit`, `recordOverrideDecision`, `approveDecision`, `revokeDecision`, `repairRuntimeMarker`, `cleanupPhaseLoop`, `checkpointPhaseLoop`, `restorePhaseLoop`, `phaseLoopStatus`, `deriveLifecycle`, `resumeLifecycle`, `isGraphPointerStale`, `nextEvents`, `phaseStateTransitions`, `nextPhaseStates`, `isLegalPhaseTransition`, `replayPhaseLifecycle`, `isVisitedPhaseSequence`, `planAttemptDelta`, `isDecisionLive`, `isQuorumMet`, `decisionRefusals`, `budgetLedgerFor`, `clearBudgetLedgers`, `setActiveGraphContext`, `setReconcileResult`, `clearReconcileResult`, and `resetPhaseLoopStateForTests`. It also exports `PhaseLoopCorruptError`, re-exports `FsmError`, and exports constants `FSM_SCHEMA_VERSION`, `PHASE_LIFECYCLES`, and `PHASE_STATE_MATRIX`, plus types including `PhaseName`, `PhaseLoopState`, `PhaseLifecycle`, `GateOutcome`, `PhaseAttemptInput`, `ShipConfirmationInput`, `AuditRecord`, `OverrideDecision`, `HtilEntry`, `HtilResolution`, `TransitionOptions`, and `RestoreReport`. Internally, the gated functions call the private `transition` helper, which calls `commitStoreMutation` when a `PhaseLoopStore` is supplied. In `src/workflow/preconditions.ts`, `evaluatePrecondition` dispatches to `planGate`, `shipConfirmation`, `htilSla`, `quorum`, `workbookComplete`, `budgetGate`, and `trainProof`, also exposed through `PRECONDITION_REGISTRY`.

## Contracts

`src/workflow/phase-loop.ts` allows only the successors Discuss→Plan, Plan→Execute, Execute→Verify, Verify→Execute, and Verify→Ship; `snapshot` throws `PhaseLoopCorruptError` for any other recorded order. Most gated calls return `GateOutcome` with `accepted`, a state snapshot, parallel `refusals` and `refusalCodes`; refused calls leave the row unchanged except for refusal recording when `TransitionOptions.at` and `recordRefusals` permit it. Accepted timestamped transitions append to a ring capped at 50 records while cumulative counters continue. Store commits retry up to three times on compare-and-swap failure, then throw a transient `FsmError`; quarantined store records throw `PhaseLoopCorruptError` before gates run, except `restorePhaseLoop`, which reports quarantine. `confirmShip` requires Verify last, a connected runtime, no open HTIL entries, and either a previously recorded passing audit matching id, kind, recorded time, and evidence rules, or a complete, live, quorum-met override. Revoked overrides never close or defer; expiry uses the caller-supplied clock and mutating paths refuse stored expiring decisions when none is supplied. Execute is blocked by an open `budget:<​nodeId>` HTIL entry and permanently refused after a recorded scope-cut; budget entries resolve only by extension or scope-cut. With `strict: true`, an FSM-refused would-be acceptance throws instead of returning a refusal. `cleanupPhaseLoop` and `checkpointPhaseLoop` throw `FsmError` on guard failure rather than returning `GateOutcome`.

## Connections

`src/workflow/phase-loop.ts` imports `commitGraphPointer` from `src/think/graph-expand.ts`, `progressOf` and step-state types from `src/pstack/ingest.ts`, `Workbook` from `src/pstack/workbook.ts`, refusal helpers from `src/workflow/gates.ts`, budget ledgers from `src/workflow/budgets.ts`, cursor helpers from `src/workflow/cursor.ts`, FSM types from `src/workflow/fsm-strict.ts`, train-proof assessment from `src/workflow/train-proof.ts`, continuum mirroring from `src/workflow/continuum-adapter.ts`, store types from `src/workflow/phase-loop-store.ts`, and `DecisionProvenance` from `src/decisions/provenance.ts`. It imports `evaluatePrecondition` from `src/workflow/preconditions.ts`, while `src/workflow/preconditions.ts` imports `decisionRefusals` and types back from `src/workflow/phase-loop.ts`.

## Review notes

Check that any new gate is routed through `src/workflow/preconditions.ts` and collected into precondition outcomes only on commit, that refusal text and codes stay parallel, and that `snapshot` deep-copies every newly added field. Verify first-write-wins fields, graph-pointer omission on failed joint commit, cursor checkpoint and branch appends, and that `afterShip` entries remain the only Ship-closed HTIL exception. For overrides, test revoked, expired, invalid-expiry, missing-clock, duplicate-approval, and quorum-short cases. For stores, test quarantine, CAS retry on a fresh row, and that unrecorded refusals write nothing.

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

- `src/workflow/phase-loop.ts`
- `src/workflow/preconditions.ts`
