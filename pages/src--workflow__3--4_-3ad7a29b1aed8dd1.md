<!-- openwiki:v1 {"module":"src/workflow (3/4)","sourcesHash":"b84284d3d68c85ed0319d57026ed6e78d10cdffdfab2834955561c3ea146aef9","sourceSha":"ad47b597b9dd2a40b7fc07c65765f0d1fb082162","sources":["src/workflow/phase-loop.ts","src/workflow/preconditions.ts"]} -->
# src/workflow (3/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/workflow/phase-loop.ts` and `src/workflow/preconditions.ts` implement the gated Discuss–Plan–Execute–Verify–Ship phase loop, its human-task and budget blockers, audit/override closing, and resume/cleanup lifecycle.

## Interface

- `src/workflow/phase-loop.ts` exports state and input types (`PhaseName`, `PhaseLoopState`, `PhaseAttemptInput`, `ShipConfirmationInput`, `AuditRecord`, `OverrideDecision`, `HtilEntry`, `HtilResolution`, `GateOutcome`, `PhaseLoopStatus`, `TransitionOptions`, `RestoreReport`), constants (`FSM_SCHEMA_VERSION`, `PHASE_LIFECYCLES`, `PHASE_STATE_MATRIX`), and `PhaseLoopCorruptError` plus a re-exported `FsmError`.
- Mutating entry points in `src/workflow/phase-loop.ts` are `attemptPhase`, `confirmShip`, `open`, `resolve`, `escalateHtilEntry`, `recordAudit`, `recordOverrideDecision`, `approveDecision`, `revokeDecision`, `repairRuntimeMarker`, `cleanupPhaseLoop`, and `checkpointPhaseLoop`; all except `cleanupPhaseLoop`/`checkpointPhaseLoop` return `GateOutcome` through the internal `transition`/`commitStoreMutation` path.
- Read/derived entry points in `src/workflow/phase-loop.ts` are `deriveLifecycle`, `nextEvents`, `phaseStateTransitions`, `nextPhaseStates`, `isLegalPhaseTransition`, `replayPhaseLifecycle`, `phaseLoopStatus`, `planAttemptDelta`, `isDecisionLive`, `isQuorumMet`, `decisionRefusals`, `restorePhaseLoop`, `isGraphPointerStale`, and `resumeLifecycle`.
- Process-local registries in `src/workflow/phase-loop.ts` are exposed via `setActiveGraphContext`, `setReconcileResult`, `clearReconcileResult`, `budgetLedgerFor`, `clearBudgetLedgers`, and `resetPhaseLoopStateForTests`.
- `src/workflow/preconditions.ts` exports the pure guards `planGate`, `shipConfirmation`, `htilSla`, `quorum`, `workbookComplete`, `budgetGate`, `trainProof`, the `PRECONDITION_REGISTRY` map, and the dispatcher `evaluatePrecondition`; `src/workflow/phase-loop.ts` calls `evaluatePrecondition` from `applyAttempt`, `applyShipConfirmation`, `open`, and its quorum helper. No external callers are shown in the supplied source.

## Contracts

- Recorded phases must walk `PHASE_SUCCESSORS` starting at `Discuss`, with `Verify -> Execute` and `Verify -> Ship` as the only branches and `Ship` terminal; `snapshot` throws `PhaseLoopCorruptError` on any other `phaseOrder`, and `isVisitedPhaseSequence` exposes the same check.
- A refused gated call returns `accepted: false` with parallel `refusals`/`refusalCodes` and, by default, writes nothing; refused attempts are persisted only when `TransitionOptions.at` and `recordRefusals` are both present, while accepted timestamped attempts always append a transition. The transition ring is capped at 50 entries, with cumulative `transitionStats` and monotonic `transitionSeq` surviving eviction.
- `attemptPhase` requires connection, next-phase order, `Execute` uplift/clarification gates plus verification-command and budget checks, and `Verify` test-citation plus optional workbook-completeness; `confirmShip` requires `afterVerify`, `Verify` last, connection, no open HTIL entries, and either a previously recorded passing audit matching id/kind/recordedAt/evidence or a complete, live, quorum-met override. Stored overrides win over presented snapshots in `effectiveDecision`.
- `OverrideDecision` liveness in `src/workflow/phase-loop.ts` rejects revoked decisions, unparseable `expiresAt`, and expiry at/after `expiresAt` when a clock is supplied; mutating paths fail closed when a stored decision has a valid `expiresAt` and no clock. Quorum counts distinct trimmed approvers, defaults to 1, and treats an invalid `quorumRequired` as unmet.
- HTIL entries block `confirmShip` while `open`; `resolve` requires evidence for `done` or a recorded decision for `deferred`, budget entries (`budget:<​nodeId>`) only via a raising `extension` or a recorded live/quorum `scope-cut`, and a scope-cut then permanently refuses that node's `Execute`. After `Ship`, HTIL/audit writes refuse except entries marked `afterShip`.
- With a store, `commitStoreMutation` reloads and reapplies up to 3 CAS attempts, throws `PhaseLoopCorruptError` on a quarantined load, and wraps other store failures as transient `FsmError`; `restorePhaseLoop` instead reports quarantine without throwing. Optional strict FSM gating converts would-be acceptances (or, with `strict: true`, refusals) via `fsm-strict.ts`, restoring the pre-gate row snapshot.

## Connections

- `src/workflow/phase-loop.ts` imports `DecisionProvenance` from `src/decisions/provenance.ts`, `commitGraphPointer` from `src/think/graph-expand.ts`, `progressOf`/`StepState` types from `src/pstack/ingest.ts`, and `Workbook` from `src/pstack/workbook.ts`.
- Within `src/workflow`, `src/workflow/phase-loop.ts` depends on `src/workflow/gates.ts` for coded refusals, `src/workflow/budgets.ts` for ledgers and `budgetHtilId`, `src/workflow/cursor.ts` for checkpoints/branches, `src/workflow/fsm-strict.ts` for `FsmError` and gating, `src/workflow/preconditions.ts` for precondition evaluation, `src/workflow/train-proof.ts` for `assessTrainProof`, and type-only `src/workflow/phase-loop-store.ts` for persistence.
- `src/workflow/preconditions.ts` imports `decisionRefusals`, `OverrideDecision`, and `PhaseName` back from `src/workflow/phase-loop.ts`, so refusal prose and quorum logic have a single source.

## Review notes

- Check refusal ordering and `refusalCodes` alignment when adding gates: `applyAttempt`, `applyShipConfirmation`, `open`, and `pushQuorumReasons` depend on evaluation order, and `src/workflow/preconditions.ts` must return identical prose.
- Check that any new `PhaseLoopState` field is copied in `snapshot`, handled for legacy absence, and preserved by `restoreRowInPlace`; several fields are first-write-wins (`graphId`, `correlationId`, `workbookRef`) or set only on accepted transitions (`schemaVersion`, cursor, graph pointer).
- Check CAS and recording behaviour together: a change must not commit on refusal without `recordRefusals`, must replay cleanly on a fresh row, and must keep `preconditionOutcomes` unmerged for unrecorded refusals.
- Check lifecycle derivations in `deriveLifecycle`, `fsmStateForLifecycle`, `fsmStateForPhaseRow`, and `PHASE_STATE_MATRIX`/`nextEvents` stay consistent, especially `paused`, `blocked`/`awaiting-decision` overlays, and terminal `completed`/`cleaned-up`/`failed`.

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
