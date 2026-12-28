<!-- openwiki:v1 {"module":"src/pstack (1/2)","sourcesHash":"9d796f70fbae80297dbbd64c588a62ac76a1ad17fffe1e8ea6769db6f4d4c2cf","sourceSha":"b05526da9d13d1c1341b368f9a6b502589c71192","sources":["src/pstack/archetypes.ts","src/pstack/background-host.ts","src/pstack/brief.ts","src/pstack/contract.ts","src/pstack/dispatcher.ts","src/pstack/envelope.ts","src/pstack/gate-intake.ts","src/pstack/ingest.ts","src/pstack/outcome.ts","src/pstack/phase-summary.ts","src/pstack/startup.ts","src/pstack/subagents.ts","src/pstack/templates.ts","src/pstack/workbook-conformance.ts"]} -->
# src/pstack (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/pstack` compiles, dispatches, executes, and verifies per-unit workbooks for the pstack fleet, including fleet resolution, session hosting, step ingestion, gate evaluation, and presentation.

## Interface

- `src/pstack/archetypes.ts`: `WorkbookArchetype`, `isWorkbookArchetype`, `ArchetypeError`, `selectWorkbookForArchetype`, returning `ArchetypeSelectionResult` with playbook, node, steps, context, and override for `compileWorkbook`.
- `src/pstack/workbook-conformance.ts`: `runWorkbookConformance`, which calls `validateWorkbook`, `compileWorkbook`, `ingestStepEvent`, and `evaluateWorkbook` in sequence.
- `src/pstack/contract.ts`: `WorkbookRef`, `EContractError`, `workbookRefFor`, `isWorkbookRef`, `verifyDigestOrRefuse`, which calls `validateWorkbook` and `workbookHandle`.
- `src/pstack/brief.ts`: `renderBrief(workbook)`, rendering header, `## Context`, and ordered `## Steps` from a `Workbook`.
- `src/pstack/dispatcher.ts`: `DispatchPhasePlaybookInput`, `dispatchPhasePlaybook`, `shouldAdvancePhase`. Internally calls `playbookForStage`, `fleetStageFor`, `resolveFleetOutcome`, `resolveStrictFlag`, `compileWorkbook`, and `guardCatalogueNames`.
- `src/pstack/outcome.ts`: `resolveStrictFlag`, `redactReason`, `workbookDigest`, `fleetStateFor`, `fleetStageFor`, `resolveFleetOutcome`, `PSTACK_STRICT_ENV`, `PSTACK_REQUIRED_ARG`, plus `FleetOutcome` and `PhaseDispatchRecord` types.
- `src/pstack/subagents.ts`: `PLAYBOOK_ROUTES`, `playbookForStage`, `resolveSubagentFleet`, `renderSubagentRoster`.
- `src/pstack/background-host.ts`: `LIVENESS_INTERVAL_MS`, `LIVENESS_THRESHOLD_MS`, `STOP_TIMEOUT_MS`, `MAX_START_ATTEMPTS`, `EVENT_STATUS`, `makeRunId`, and `BackgroundHost` with `start`, `reenter`, `checkLiveness`, `reconcile`, `recordWorkers`, `replay`, `stop`, `captureOutput`, `consumeOutput`, `formatStatus`, `instanceCount`, `getHandle`, `getStatus`, `isLive`, `isFresh`, `dispose`.
- `src/pstack/ingest.ts`: `StepEvent`, `StepState`, `StepStateStore`, `InMemoryStepStateStore`, `IngestError`, `ingestStepEvent`, `progressOf`.
- `src/pstack/gate-intake.ts`: `GateFinding`, `GateResult`, `StepEvidence`, `verdictForFindings`, `evaluateWorkbook`.
- `src/pstack/envelope.ts`: `EnvelopeEvent`, `buildStepTransitionEvent`, `buildLoopTransitionEvent`, `validateEnvelopeEvent`, `emitEnvelopeEvent`, `projectWorkbookSteps`.
- `src/pstack/startup.ts`: `STARTUP_PHASES`, `createStartupClock`, `budgetCheck`, `createCapsule`, `validateCapsule`, `resolveCapsule`, `TamperError`.
- `src/pstack/templates.ts`: `TEMPLATE_VERSION`, the five `*_TEMPLATE_V1` constants, `TEMPLATE_REGISTRY`, `TemplateError`, `validateTemplate`, `loadTemplate`, `diffTemplate`, `recordDeviation`.
- `src/pstack/phase-summary.ts`: `sanitizeRenderText`, `wordTagForState`, `elideWithTruncatedMarker`, `fleetToken`, `formatPhaseSummaryLine`, `resolvePhaseSummaryLine`, `renderProvenanceLines`, and the four `render*Surface` functions.

## Contracts

- Typed refusals are returned as values, not thrown, in `src/pstack/archetypes.ts` (`E-ARCHETYPE`), `src/pstack/contract.ts` (`E-CONTRACT`, distinguishing `stale` when `expectedDigest === workbook.predecessor` from `mismatch`), `src/pstack/ingest.ts` (`E-INGEST`), `src/pstack/startup.ts` (`E-CAPSULE-TAMPER`), and `src/pstack/templates.ts` (`E-TEMPLATE`); outer `try/catch` blocks convert unexpected exceptions into those refusals.
- `src/pstack/dispatcher.ts` gates in code order: blank `planContext` blocks before fleet resolution; missing or unreadable required workbook files block with the path named; fleet failure returns a landed vanilla unit unless strict, where it blocks; a routed playbook title absent from `fleet.playbooks` blocks; `shouldAdvancePhase` requires at least one unit and every unit `landed`. `resolveStrictFlag` in `src/pstack/outcome.ts` returns true if any of `strict`, `configStrict`, `env[PSTACK_STRICT_ENV] === "1"`, or `argv` containing `--pstack-required` is true.
- `src/pstack/ingest.ts` rejects duplicate transitions, `started` not first, check before `started`, a second check result, evidence before `started` (`out-of-order`), evidence with no check (`skip-check`), and evidence after `check-failed` (`complete-with-failing-check`); `complete` requires both `check-passed` and `evidence-attached`, and earlier workbook steps must be complete before a later step starts.
- `src/pstack/gate-intake.ts`: empty findings pass; any `failed-evidence` finding yields `rework`; otherwise findings yield `partial`. `evaluateWorkbook` adds `missing-evidence` per unevidenced step and `missing-acceptance-criteria` when the filtered criteria list is empty.
- `src/pstack/background-host.ts`: `start` no-ops when a live handle exists for the run id or a different `activeRunId` is set; startup attempts are bounded by `MAX_START_ATTEMPTS` (2) and restarts by `MAX_RESTARTS` (1) before `degraded`; `stop` sets `orphaned` and calls `reap` on refusal, throw, or timeout past `stopTimeout`; `onOutcome` fires once per run via `outcomeNotified` and only for terminal statuses.
- `src/pstack/envelope.ts` builders refuse unknown step, unmappable phase, missing or pattern-failing correlation id, non-integer or negative `seq`, empty from/to states, and non-ISO `at`; `projectWorkbookSteps` returns `undefined` when no event matches the workbook handle.
- `src/pstack/startup.ts`: `createStartupClock` clamps each reading to at least the previous entry's `atMs`; `budgetCheck` throws `RangeError` for a negative or non-finite budget; `validateCapsule` refuses malformed shape, run-id mismatch, and digest mismatch, and `resolveCapsule` maps any refusal to `{ mode: "cold" }`.

## Connections

- Node builtins: `node:crypto` (`createHash`) in `src/pstack/archetypes.ts`, `src/pstack/dispatcher.ts`, `src/pstack/envelope.ts`, `src/pstack/outcome.ts`, `src/pstack/startup.ts`, `src/pstack/workbook-conformance.ts`; `node:fs` in `src/pstack/dispatcher.ts` and `src/pstack/outcome.ts`; `node:os` and `node:path` in `src/pstack/background-host.ts` and `src/pstack/subagents.ts`.
- Sibling modules not shown here are imported by name: `Workbook`, `compileWorkbook`, `validateWorkbook`, `workbookHandle`, `WorkbookRegistry`, `BoundWorkbookRef`, `CompileWorkbookInput` from `./workbook.ts`.
- `../redact.ts` (`redactSecrets`) in `src/pstack/background-host.ts` and `src/pstack/outcome.ts`; `../shared.ts` (`isRecord`) in `src/pstack/startup.ts` and `src/pstack/templates.ts`; `../cursor/pstack.ts` and `../swarm/pool.ts` in `src/pstack/subagents.ts`; `../workflow/guard-catalogue.ts`, `../workflow/phase-loop.ts`, and `../workflow/preconditions.ts` in `src/pstack/dispatcher.ts`, `src/pstack/envelope.ts`, and `src/pstack/templates.ts`; `../gateway/settings.ts` and `../gateway/substrate.ts` in `src/pstack/envelope.ts`.

## Review notes

- Check that playbook titles in `ARCHETYPE_PLAYBOOKS` and template skeletons stay within the `PLAYBOOK_ROUTES` titles produced by `playbookForStage`, and that archetype step suffixes in `stepsFor` match `workbookSkeleton.stepSuffixes` in `src/pstack/templates.ts`.
- Check the playbook digest derivation `` `${name}@​1` `` stays identical in `src/pstack/archetypes.ts` and `compileBoundWorkbook` in `src/pstack/dispatcher.ts`.
- Check any change to step transition order in `src/pstack/ingest.ts` against the fixed `started -> check-passed -> evidence-attached` sequence in `src/pstack/workbook-conformance.ts` and the `fromState`/`toState` values passed to `buildStepTransitionEvent`.
- Check that `summaryLine` formats in `src/pstack/dispatcher.ts`, `src/pstack/outcome.ts`, and `src/pstack/phase-summary.ts` change together, and that new rendered text passes through `sanitizeRenderText` or `redactReason`/`redactSecrets`.
- Check new envelope fields against `validateEnvelopeEvent`, the closed `LOOP_PHASES` set, and the correlation/idempotency patterns in `src/pstack/envelope.ts`.

<!-- openwiki:generated -->

## Used by

- `src/claude/hook.ts`
- `src/doctor/pstack-check.ts`
- `src/gateway/loop-recall.ts`
- `src/gateway/trace.ts`
- `src/workflow/phase-loop.ts`
- `src/workflow/program-closeout.ts`
- `tools/canary/canary.ts`
- `tools/scorecard/scorecard.ts`

## Files

- `src/pstack/archetypes.ts`
- `src/pstack/background-host.ts`
- `src/pstack/brief.ts`
- `src/pstack/contract.ts`
- `src/pstack/dispatcher.ts`
- `src/pstack/envelope.ts`
- `src/pstack/gate-intake.ts`
- `src/pstack/ingest.ts`
- `src/pstack/outcome.ts`
- `src/pstack/phase-summary.ts`
- `src/pstack/startup.ts`
- `src/pstack/subagents.ts`
- `src/pstack/templates.ts`
- `src/pstack/workbook-conformance.ts`
