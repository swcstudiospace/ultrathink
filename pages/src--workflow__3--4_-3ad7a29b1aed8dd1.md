<!-- openwiki:v1 {"module":"src/workflow (3/4)","sourcesHash":"ec65c2e7187e9edc711301b41e01a98108328693242fd02c9d2197564a98f044","sourceSha":"ebe9d78f46c28c573db9de9ecea3d1a6dbc4edc3","sources":["src/workflow/phase-loop.ts","src/workflow/preconditions.ts"]} -->
# src/workflow (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part implements the recorded Discuss–Plan–Execute–Verify–Ship phase loop, with gated transitions, human items, audits, overrides, budgets, and checkpoint/restore over an injected store.

## Interface

- `src/workflow/phase-loop.ts` exports the mutating gates `attemptPhase`, `confirmShip`, `open`, `resolve`, `escalateHtilEntry`, `recordAudit`, `recordOverrideDecision`, `approveDecision`, `revokeDecision`, and `repairRuntimeMarker`; most return `GateOutcome`/`ShipConfirmation` (`accepted`, snapshot `state`, `refusals`, parallel `refusalCodes`). `cleanupPhaseLoop` and `checkpointPhaseLoop` return `void` and throw; `restorePhaseLoop` returns `RestoreReport` instead of throwing on quarantine.
- Read/derived exports include `phaseLoopStatus`, `deriveLifecycle`, `resumeLifecycle`, `isGraphPointerStale`, `nextEvents`, `PHASE_STATE_MATRIX`, `phaseStateTransitions`, `nextPhaseStates`, `isLegalPhaseTransition`, `replayPhaseLifecycle`, `planAttemptDelta`, `isDecisionLive`, `isQuorumMet`, `decisionRefusals`, and `isVisitedPhaseSequence`. Process-state exports are `setActiveGraphContext`, `setReconcileResult`/`clearReconcileResult`, `budgetLedgerFor`/`clearBudgetLedgers`, and `resetPhaseLoopStateForTests`. It also re-exports `FsmError` and defines `PhaseLoopCorruptError`.
- `src/workflow/preconditions.ts` exports context types, `Precondition`, `PreconditionOutcome`, `PreconditionOutcomeMap`, the named preconditions (`planGate`, `shipConfirmation`, `htilSla`, `quorum`, `workbookComplete`, `budgetGate`, `trainProof`), `PRECONDITION_REGISTRY`, and `evaluatePrecondition`, which dispatches solely on `inputSource`.
- Within the given source, `attemptPhase`, `confirmShip`, `open`, `resolve`, `escalateHtilEntry`, `recordAudit`, `recordOverrideDecision`, `approveDecision`, and `revokeDecision` call the private `transition()`; no external callers are shown.

## Contracts

- `snapshot()` throws `PhaseLoopCorruptError` if `phaseOrder` does not walk `Discuss->Plan->Execute->Verify`, plus `Verify->Execute` and `Verify->Ship`; `Ship` has no successor. `deriveLifecycle` returns `cleaned-up` before `completed`, `paused` only when a checkpoint argument is supplied, then `awaiting-decision` for any open HTIL entry, otherwise the last recorded phase.
- `attemptPhase` requires connection, next-phase, and—for Execute—`completeUpliftCount >= 1`, zero blocking clarifications, and delegated verification-command checks; an open `budget:<​nodeId>` entry or a recorded scope-cut refuses Execute, and Verify applies test-citation and optional workbook-completeness checks. Accepted attempts set `runtimeSessionId`, append the phase, and increment `executeStarts` for Execute; a guarded Verify→Execute attempt appends an `AttemptDelta` and opens a cursor branch.
- `confirmShip` accumulates refusals for not-after-Verify, Verify-not-last, disconnection, missing close record, workbook incompleteness, train-proof failures, and every open HTIL entry. A close record is either a previously recorded passing audit matching id/kind/`recordedAt` and evidence rules, or a complete, live, quorum-met override; failure hashes refuse even for override closes, while inclusion/joint-verdict failures are waived only when `closedBy.kind === "override"`. Success pushes `Ship`, sets `shipStarts = 1`, increments `operatorConfirmations`, and records `closedBy`.
- HTIL `done` requires evidence and resolver fields; `deferred` requires a recorded audit/closed-by id or a live quorum-met override. Budget entries cannot defer and require an extension or scope-cut exit; extensions must raise limits known to the in-process ledger. Decisions are revoked if any revocation field is non-blank; invalid expiry/quorum, revocation, expiry, and short quorum appear in `decisionRefusals`, and mutating paths refuse a valid `expiresAt` when no clock is supplied.
- `transition()` records accepted transitions whenever `at` is present, refused ones only with `recordRefusals`, caps history at 50, and maintains cumulative counters/sequence. With a store, `commitStoreMutation` reloads and retries up to 3 CAS attempts, throws `PhaseLoopCorruptError` on quarantine, and wraps other store failures as transient `FsmError`; a strict FSM gate converts a would-be acceptance into a refusal, or throws when `strict` is true. `cleanupPhaseLoop` and `checkpointPhaseLoop` throw `FsmError` (`guard`/`rejection`) on guard failure.

## Connections

- `src/workflow/phase-loop.ts` depends on `src/decisions/provenance.ts` (types), `src/think/graph-expand.ts` (`commitGraphPointer`), `src/pstack/ingest.ts` and `src/pstack/workbook.ts`, plus sibling `gates.ts`, `budgets.ts`, `cursor.ts`, `fsm-strict.ts`, `preconditions.ts`, `train-proof.ts`, `continuum-adapter.ts`, and `phase-loop-store.ts` types.
- `src/workflow/preconditions.ts` imports `decisionRefusals` and types from `src/workflow/phase-loop.ts`, while `phase-loop.ts` imports `evaluatePrecondition` from `preconditions.ts`, forming a mutual import between the two files.

## Review notes

- Check refusal ordering and accumulation: `planGate` returns its first failure, `applyShipConfirmation` accumulates, and `pushQuorumReasons` walks `decisionRefusals` without repeating a reason. Changes to prose also affect `refusalCodeForMessage`-derived codes in `gates.ts` consumers.
- Verify any new `PhaseLoopState` field is deep-copied in `snapshot()` and handled by `restoreRowInPlace`; missing fields leak shared mutation or stale values.
- Test CAS retries, because `transition()` re-runs the apply function on a fresh row and clears collected precondition outcomes; also check that unrecorded refusals leave persisted state unchanged and that accepted transitions stamp `schemaVersion`, first-write-wins `graphId`/`correlationId`/`workbookRef`, journal entries, and the cursor checkpoint exactly once.
- Re-check terminal and `afterShip` exceptions, `paused` being ungated in FSM mapping, and clock-free versus clock-supplied expiry paths separately.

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

- `src/workflow/phase-loop.ts`
- `src/workflow/preconditions.ts`
